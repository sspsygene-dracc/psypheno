// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ALL_CONTROLS_SENTINEL_ID } from "@/lib/gene-query";

function createFixtureDb(): string {
  const p = path.join(
    os.tmpdir(),
    `sspsygene-sugg-${process.pid}-${Math.random().toString(36).slice(2)}.db`,
  );
  const db = new Database(p);
  db.exec(`
    CREATE TABLE central_gene (
      id INTEGER PRIMARY KEY,
      human_symbol TEXT,
      mouse_symbols TEXT,
      human_synonyms TEXT,
      mouse_synonyms TEXT,
      num_datasets INTEGER,
      kind TEXT DEFAULT 'gene'
    );
    CREATE TABLE extra_mouse_symbols (
      central_gene_id INTEGER,
      symbol TEXT
    );
    CREATE TABLE extra_gene_synonyms (
      central_gene_id INTEGER,
      synonym TEXT
    );
    CREATE TABLE data_tables (
      table_name TEXT,
      link_tables TEXT
    );
    CREATE TABLE ds_link (
      id INTEGER,
      central_gene_id INTEGER
    );
    INSERT INTO data_tables VALUES ('ds', 'gene:ds_link:perturbed,target:ds_link:target');
    INSERT INTO central_gene VALUES
      (0, 'A1BG', 'A1bg', NULL, NULL, 3, 'gene'),
      (1, 'A_10', NULL, NULL, NULL, 5, 'gene'),
      (2, 'AB10', NULL, NULL, NULL, 6, 'gene'),
      (3, 'CTL1', NULL, NULL, NULL, 4, 'control'),
      (4, 'CTL2', NULL, NULL, NULL, 3, 'control'),
      (5, 'CTL3', NULL, NULL, NULL, 2, 'control');
    INSERT INTO ds_link VALUES (1, 0), (2, 1), (3, 2), (4, 3), (5, 4), (6, 5);
  `);
  db.close();
  return p;
}

describe("suggestions hardening", () => {
  const created: string[] = [];

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    delete process.env.SSPSYGENE_DATA_DB;
    while (created.length) {
      try {
        fs.unlinkSync(created.pop()!);
      } catch {
        /* ignore */
      }
    }
  });

  it("escapes LIKE wildcards %, _, and \\ in prefix searches", async () => {
    const dbPath = createFixtureDb();
    created.push(dbPath);
    process.env.SSPSYGENE_DATA_DB = dbPath;

    const { fetchGeneSuggestions } = await import("@/lib/suggestions");

    expect(fetchGeneSuggestions("%", 8)).toEqual([]);
    expect(fetchGeneSuggestions("_", 8)).toEqual([]);
    expect(fetchGeneSuggestions("\\", 8)).toEqual([]);

    const underscoreHits = fetchGeneSuggestions("A_1", 8);
    expect(underscoreHits.map((s) => s.humanSymbol)).toEqual(["A_10"]);
  });

  it("clamps pageLimit >= 1 to prevent LIMIT -1 dumping all controls", async () => {
    const dbPath = createFixtureDb();
    created.push(dbPath);
    process.env.SSPSYGENE_DATA_DB = dbPath;

    const { fetchGeneSuggestions } = await import("@/lib/suggestions");

    for (const badLimit of [0, -3]) {
      const res = fetchGeneSuggestions("control", badLimit);
      expect(res).toHaveLength(1);
      expect(res[0].centralGeneId).toBe(ALL_CONTROLS_SENTINEL_ID);
    }

    const nanRes = fetchGeneSuggestions("control", Number.NaN);
    expect(nanRes).toHaveLength(4);
    expect(nanRes[0].centralGeneId).toBe(ALL_CONTROLS_SENTINEL_ID);

    const normal = fetchGeneSuggestions("control", 3);
    expect(normal).toHaveLength(3);
    expect(normal[0].centralGeneId).toBe(ALL_CONTROLS_SENTINEL_ID);
  });

  it("materializes directional temp table only once for control search with direction", async () => {
    const dbPath = createFixtureDb();
    created.push(dbPath);
    process.env.SSPSYGENE_DATA_DB = dbPath;

    const { getDb } = await import("@/lib/db");
    const db = getDb();
    const execSpy = vi.spyOn(db, "exec");

    const { fetchGeneSuggestions } = await import("@/lib/suggestions");
    const pert = fetchGeneSuggestions("control", 8, "perturbed");
    expect(pert.length).toBeGreaterThan(1);

    const createCalls = execSpy.mock.calls.filter(([sql]) =>
      String(sql).includes("CREATE TEMP TABLE _autocomplete_perturbed_ids"),
    );
    expect(createCalls).toHaveLength(1);

    // Subsequent prefix search reuses the already-materialized temp table too.
    const hits = fetchGeneSuggestions("A1B", 8, "perturbed");
    expect(hits.map((s) => s.humanSymbol)).toEqual(["A1BG"]);
    const createCallsAfter = execSpy.mock.calls.filter(([sql]) =>
      String(sql).includes("CREATE TEMP TABLE _autocomplete_perturbed_ids"),
    );
    expect(createCallsAfter).toHaveLength(1);
  });
});
