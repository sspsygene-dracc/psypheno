import {
  escapeLike,
  parseLinkTablesForDirection,
  type SearchDirection,
} from "@/lib/gene-query";
import {
  SearchSuggestion,
  buildAllControlsSuggestion,
  type CentralGeneKind,
} from "@/state/SearchSuggestion";
import type Database from "better-sqlite3";

interface GeneSuggestionRow {
  id: number;
  human_symbol: string | null;
  mouse_symbols: string | null;
  human_synonyms: string | null;
  mouse_synonyms: string | null;
  dataset_count: number;
  kind: CentralGeneKind;
}

// Typing `control` (or `controls`) in the search box is a shorthand for
// "show me every kind='control' entry across all datasets" — useful for
// sanity-checking volcanoes and finding what each Perturb-seq study used
// as its negative control. Case-insensitive; trimmed.
const CONTROL_KEYWORDS = new Set(["control", "controls"]);

type StmtTriple = {
  stmtHuman: Database.Statement;
  stmtMouse: Database.Statement;
  stmtSynonym: Database.Statement;
};

// Per-connection prepared statements and directional temp-table names, keyed
// by Database instance in a WeakMap so closed connections are never pinned and
// alternating handles never thrash or re-materialize temp tables.
interface SuggestionsCache {
  stmtsAll: StmtTriple | null;
  stmtsPerturbed: StmtTriple | null;
  stmtsTarget: StmtTriple | null;
  stmtControlsAll: Database.Statement | null;
  stmtControlsPerturbed: Database.Statement | null;
  stmtControlsTarget: Database.Statement | null;
  tempPerturbed: string | null | undefined;
  tempTarget: string | null | undefined;
}

const dbCaches = new WeakMap<Database.Database, SuggestionsCache>();

function cacheFor(db: Database.Database): SuggestionsCache {
  let cache = dbCaches.get(db);
  if (!cache) {
    cache = {
      stmtsAll: null,
      stmtsPerturbed: null,
      stmtsTarget: null,
      stmtControlsAll: null,
      stmtControlsPerturbed: null,
      stmtControlsTarget: null,
      tempPerturbed: undefined,
      tempTarget: undefined,
    };
    dbCaches.set(db, cache);
  }
  return cache;
}

// Materialize a TEMP table containing the distinct central_gene_ids that
// appear in any link table tagged with the given direction, then return its
// name. The temp DB is writable even on a read-only main connection, and
// querying a single PK-indexed temp table beats re-running the union of N
// link-table scans on every keystroke. Returns null when no link tables
// match the direction (autocomplete should yield nothing).
function materializeDirectionalIds(
  db: Database.Database,
  direction: SearchDirection,
): string | null {
  const rows = db
    .prepare(`SELECT link_tables FROM data_tables`)
    .all() as Array<{ link_tables: string | null }>;
  const linkTables = new Set<string>();
  for (const r of rows) {
    if (!r.link_tables) continue;
    for (const lt of parseLinkTablesForDirection(r.link_tables, direction)) {
      linkTables.add(lt);
    }
  }
  if (linkTables.size === 0) return null;
  const tempName = `_autocomplete_${direction}_ids`;
  db.exec(`DROP TABLE IF EXISTS temp.${tempName}`);
  db.exec(
    `CREATE TEMP TABLE ${tempName} (central_gene_id INTEGER PRIMARY KEY)`,
  );
  // Table identifiers can't be bound, so concatenate. Values come from
  // sanitizeIdentifier inside parseLinkTablesForDirection.
  for (const lt of linkTables) {
    db.exec(
      `INSERT OR IGNORE INTO temp.${tempName} (central_gene_id) ` +
        `SELECT central_gene_id FROM ${lt}`,
    );
  }
  return tempName;
}

function prepareTriple(
  db: Database.Database,
  directionalIdsTable: string | null,
): StmtTriple {
  const filterDirect = directionalIdsTable
    ? `AND id IN (SELECT central_gene_id FROM temp.${directionalIdsTable})`
    : "";
  const filterJoined = directionalIdsTable
    ? `AND cg.id IN (SELECT central_gene_id FROM temp.${directionalIdsTable})`
    : "";

  const stmtHuman = db.prepare(`
    SELECT id, human_symbol, mouse_symbols, human_synonyms, mouse_synonyms,
           num_datasets AS dataset_count, kind
    FROM central_gene
    WHERE human_symbol LIKE ? ESCAPE '\\' COLLATE NOCASE
    ${filterDirect}
    ORDER BY num_datasets DESC, human_symbol ASC
    LIMIT ?
  `);

  const stmtMouse = db.prepare(`
    SELECT cg.id AS id, cg.human_symbol AS human_symbol,
           cg.mouse_symbols AS mouse_symbols, cg.human_synonyms AS human_synonyms,
           cg.mouse_synonyms AS mouse_synonyms, cg.num_datasets AS dataset_count,
           cg.kind AS kind
    FROM extra_mouse_symbols ms
    JOIN central_gene cg ON cg.id = ms.central_gene_id
    WHERE ms.symbol LIKE ? ESCAPE '\\' COLLATE NOCASE
    ${filterJoined}
    GROUP BY cg.id
    ORDER BY cg.num_datasets DESC, cg.human_symbol ASC
    LIMIT ?
  `);

  const stmtSynonym = db.prepare(`
    SELECT cg.id AS id, cg.human_symbol AS human_symbol,
           cg.mouse_symbols AS mouse_symbols, cg.human_synonyms AS human_synonyms,
           cg.mouse_synonyms AS mouse_synonyms, cg.num_datasets AS dataset_count,
           cg.kind AS kind
    FROM extra_gene_synonyms gs
    JOIN central_gene cg ON cg.id = gs.central_gene_id
    WHERE gs.synonym LIKE ? ESCAPE '\\' COLLATE NOCASE
    ${filterJoined}
    GROUP BY cg.id
    ORDER BY cg.num_datasets DESC, cg.human_symbol ASC
    LIMIT ?
  `);

  return { stmtHuman, stmtMouse, stmtSynonym };
}

// Keyword path: "control" returns every kind='control' entry, scoped by
// the current direction (perturbed vs target). Compiled once per
// direction per connection, like the other prepared statements.
function prepareControlsStmt(
  db: Database.Database,
  directionalIdsTable: string | null,
): Database.Statement {
  const filterDirect = directionalIdsTable
    ? `AND id IN (SELECT central_gene_id FROM temp.${directionalIdsTable})`
    : "";
  return db.prepare(`
    SELECT id, human_symbol, mouse_symbols, human_synonyms, mouse_synonyms,
           num_datasets AS dataset_count, kind
    FROM central_gene
    WHERE kind = 'control'
    ${filterDirect}
    ORDER BY num_datasets DESC, human_symbol ASC, mouse_symbols ASC
    LIMIT ?
  `);
}

function getDirectionalTempTable(
  db: Database.Database,
  direction: SearchDirection,
): string | null {
  const cache = cacheFor(db);
  if (direction === "perturbed") {
    if (cache.tempPerturbed === undefined) {
      cache.tempPerturbed = materializeDirectionalIds(db, "perturbed");
    }
    return cache.tempPerturbed;
  }
  if (cache.tempTarget === undefined) {
    cache.tempTarget = materializeDirectionalIds(db, "target");
  }
  return cache.tempTarget;
}

function getControlsStmt(
  db: Database.Database,
  direction: SearchDirection | null,
): Database.Statement | null {
  const cache = cacheFor(db);
  if (direction == null) {
    if (!cache.stmtControlsAll) {
      cache.stmtControlsAll = prepareControlsStmt(db, null);
    }
    return cache.stmtControlsAll;
  }
  if (direction === "perturbed") {
    if (!cache.stmtControlsPerturbed) {
      const tempName = getDirectionalTempTable(db, "perturbed");
      if (!tempName) return null;
      cache.stmtControlsPerturbed = prepareControlsStmt(db, tempName);
    }
    return cache.stmtControlsPerturbed;
  }
  if (!cache.stmtControlsTarget) {
    const tempName = getDirectionalTempTable(db, "target");
    if (!tempName) return null;
    cache.stmtControlsTarget = prepareControlsStmt(db, tempName);
  }
  return cache.stmtControlsTarget;
}

/**
 * Build one direction's autocomplete id list ahead of the first keystroke.
 * It scans every link table in that direction (about a second on the big
 * DB), so the warm-up does it instead of the first person to type.
 */
export function warmSuggestions(
  db: Database.Database,
  direction: SearchDirection,
): void {
  getStmts(db, direction);
}

function getStmts(
  db: Database.Database,
  direction: SearchDirection | null,
): StmtTriple | null {
  const cache = cacheFor(db);

  if (direction == null) {
    if (!cache.stmtsAll) cache.stmtsAll = prepareTriple(db, null);
    return cache.stmtsAll;
  }

  if (direction === "perturbed") {
    if (!cache.stmtsPerturbed) {
      const tempName = getDirectionalTempTable(db, "perturbed");
      // No link tables in this direction → no autocomplete results.
      if (!tempName) return null;
      cache.stmtsPerturbed = prepareTriple(db, tempName);
    }
    return cache.stmtsPerturbed;
  }

  if (!cache.stmtsTarget) {
    const tempName = getDirectionalTempTable(db, "target");
    if (!tempName) return null;
    cache.stmtsTarget = prepareTriple(db, tempName);
  }
  return cache.stmtsTarget;
}

function rowToSuggestion(
  r: GeneSuggestionRow,
  searchText: string,
): SearchSuggestion {
  const mouseSymbols = r.mouse_symbols
    ? r.mouse_symbols.split(",").filter(Boolean)
    : null;
  return {
    centralGeneId: r.id,
    searchQuery: searchText,
    displayLabel: r.human_symbol ?? mouseSymbols?.[0] ?? null,
    humanSymbol: r.human_symbol,
    mouseSymbols,
    humanSynonyms: r.human_synonyms
      ? r.human_synonyms.split(",").filter(Boolean)
      : null,
    mouseSynonyms: r.mouse_synonyms
      ? r.mouse_synonyms.split(",").filter(Boolean)
      : null,
    datasetCount: r.dataset_count,
    kind: r.kind ?? "gene",
  };
}

export function fetchGeneSuggestions(
  db: Database.Database,
  text: string,
  pageLimit: number = 8,
  direction: SearchDirection | null = null,
): SearchSuggestion[] {
  const limit = Number.isFinite(pageLimit)
    ? Math.max(1, Math.floor(pageLimit))
    : 8;
  const searchText = text.trim().replace(/['"]/g, "");
  if (!searchText) return [];

  // Keyword path: "control" / "controls" → return every kind='control'
  // entry, with a synthetic "all controls" aggregate suggestion at the
  // top so the user can pick "every control across this dataset" with
  // one click instead of selecting NonTarget1 / SafeTarget / GFP / …
  // individually. Documented in docs/wrangler_gene_cleanup.md so users
  // can discover it. Bypasses the LIKE-prefix three-stage flow.
  if (CONTROL_KEYWORDS.has(searchText.toLowerCase())) {
    const ctlStmt = getControlsStmt(db, direction);
    if (!ctlStmt) return [];
    const rows = ctlStmt.all(limit - 1) as GeneSuggestionRow[];
    return [
      buildAllControlsSuggestion(rows.length),
      ...rows.map((r) => rowToSuggestion(r, searchText)),
    ];
  }

  const likePrefix = `${escapeLike(searchText)}%`;
  const stmts = getStmts(db, direction);
  if (!stmts) return [];
  const stages = [stmts.stmtHuman, stmts.stmtMouse, stmts.stmtSynonym];

  const seenIds = new Set<number>();
  const allRows: GeneSuggestionRow[] = [];

  for (const stmt of stages) {
    if (allRows.length >= limit) break;

    const needed = limit - allRows.length;
    // Fetch extra rows to account for dedup filtering
    const rows = stmt.all(likePrefix, needed + seenIds.size) as GeneSuggestionRow[];

    for (const row of rows) {
      if (seenIds.has(row.id)) continue;
      seenIds.add(row.id);
      allRows.push(row);
      if (allRows.length >= limit) break;
    }
  }

  return allRows.map((r) => rowToSuggestion(r, searchText));
}
