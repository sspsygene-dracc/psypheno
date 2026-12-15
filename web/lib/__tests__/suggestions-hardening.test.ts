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
    const db = new Database(dbPath, { readonly: true });
    try {
      const { fetchGeneSuggestions } = await import("@/lib/suggestions");

      expect(fetchGeneSuggestions(db, "%", 8)).toEqual([]);
      expect(fetchGeneSuggestions(db, "_", 8)).toEqual([]);
      expect(fetchGeneSuggestions(db, "\\", 8)).toEqual([]);

      const underscoreHits = fetchGeneSuggestions(db, "A_1", 8);
      expect(underscoreHits.map((s) => s.humanSymbol)).toEqual(["A_10"]);
    } finally {
      db.close();
    }
  });

  it("clamps pageLimit >= 1 to prevent LIMIT -1 dumping all controls", async () => {
    const dbPath = createFixtureDb();
    created.push(dbPath);
    const db = new Database(dbPath, { readonly: true });
    try {
      const { fetchGeneSuggestions } = await import("@/lib/suggestions");

      for (const badLimit of [0, -3]) {
        const res = fetchGeneSuggestions(db, "control", badLimit);
        expect(res).toHaveLength(1);
        expect(res[0].centralGeneId).toBe(ALL_CONTROLS_SENTINEL_ID);
      }

      const nanRes = fetchGeneSuggestions(db, "control", Number.NaN);
      expect(nanRes).toHaveLength(4);
      expect(nanRes[0].centralGeneId).toBe(ALL_CONTROLS_SENTINEL_ID);

      const normal = fetchGeneSuggestions(db, "control", 3);
      expect(normal).toHaveLength(3);
      expect(normal[0].centralGeneId).toBe(ALL_CONTROLS_SENTINEL_ID);
    } finally {
      db.close();
    }
  });

  it("materializes directional temp table only once across control and prefix searches in either order", async () => {
    const dbPath = createFixtureDb();
    created.push(dbPath);
    const db1 = new Database(dbPath, { readonly: true });
    const db2 = new Database(dbPath, { readonly: true });
    try {
      const execSpy1 = vi.spyOn(db1, "exec");
      const execSpy2 = vi.spyOn(db2, "exec");

      const { fetchGeneSuggestions } = await import("@/lib/suggestions");

      // Order 1: control search first, then prefix search.
      const pert = fetchGeneSuggestions(db1, "control", 8, "perturbed");
      expect(pert.length).toBeGreaterThan(1);

      const createCalls1 = execSpy1.mock.calls.filter(([sql]) =>
        String(sql).includes("CREATE TEMP TABLE _autocomplete_perturbed_ids"),
      );
      expect(createCalls1).toHaveLength(1);

      const hits = fetchGeneSuggestions(db1, "A1B", 8, "perturbed");
      expect(hits.map((s) => s.humanSymbol)).toEqual(["A1BG"]);
      const createCalls1After = execSpy1.mock.calls.filter(([sql]) =>
        String(sql).includes("CREATE TEMP TABLE _autocomplete_perturbed_ids"),
      );
      expect(createCalls1After).toHaveLength(1);

      // Order 2 on a second handle: prefix search first, then control search.
      const hits2 = fetchGeneSuggestions(db2, "A1B", 8, "perturbed");
      expect(hits2.map((s) => s.humanSymbol)).toEqual(["A1BG"]);
      const pert2 = fetchGeneSuggestions(db2, "control", 8, "perturbed");
      expect(pert2.length).toBeGreaterThan(1);

      const createCalls2 = execSpy2.mock.calls.filter(([sql]) =>
        String(sql).includes("CREATE TEMP TABLE _autocomplete_perturbed_ids"),
      );
      expect(createCalls2).toHaveLength(1);

      // Alternating back to db1 must reuse db1's WeakMap cache without dropping/recreating its temp table.
      const hits1Again = fetchGeneSuggestions(db1, "A1B", 8, "perturbed");
      expect(hits1Again.map((s) => s.humanSymbol)).toEqual(["A1BG"]);
      const createCalls1Final = execSpy1.mock.calls.filter(([sql]) =>
        String(sql).includes("CREATE TEMP TABLE _autocomplete_perturbed_ids"),
      );
      expect(createCalls1Final).toHaveLength(1);
    } finally {
      db1.close();
      db2.close();
    }
  });
});
