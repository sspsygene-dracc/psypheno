import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import type { NextApiRequest, NextApiResponse } from "next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RegionSignalResponse } from "@/pages/api/region-signal";

function mockReqRes(
  method: string,
  query: Record<string, string> = {},
): {
  req: NextApiRequest;
  res: NextApiResponse;
  result: () => { status: number; body: unknown };
} {
  let statusCode = 200;
  let body: unknown = null;
  const headers: Record<string, string | string[]> = {};
  const req = {
    method,
    query,
    headers: {},
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as NextApiRequest;
  const res = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    setHeader(k: string, v: string | string[]) {
      headers[k.toLowerCase()] = v;
      return this;
    },
    getHeader(k: string) {
      return headers[k.toLowerCase()];
    },
    json(payload: unknown) {
      body = payload;
      return this;
    },
    end(payload?: unknown) {
      if (payload !== undefined) body = payload;
      return this;
    },
  } as unknown as NextApiResponse;
  return { req, res, result: () => ({ status: statusCode, body }) };
}

function buildFixtureDb(): string {
  const dbPath = path.join(
    os.tmpdir(),
    `sspsygene-region-signal-${process.pid}-${Math.random().toString(36).slice(2)}.db`,
  );
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE central_gene (
      id INTEGER PRIMARY KEY,
      human_symbol TEXT,
      mouse_symbols TEXT,
      human_synonyms TEXT,
      mouse_synonyms TEXT,
      num_datasets INTEGER DEFAULT 2,
      kind TEXT NOT NULL DEFAULT 'gene'
    );
    INSERT INTO central_gene (id, human_symbol, mouse_symbols, num_datasets)
      VALUES (1, 'SETD1A', 'Setd1a', 5), (2, 'TARGETA', 'TargetA', 2);
    CREATE TABLE extra_mouse_symbols (central_gene_id INTEGER, symbol TEXT);
    INSERT INTO extra_mouse_symbols VALUES (1, 'Setd1a'), (2, 'TargetA');
    CREATE TABLE extra_gene_synonyms (central_gene_id INTEGER, synonym TEXT);

    CREATE TABLE data_tables (
      table_name TEXT PRIMARY KEY,
      medium_label TEXT,
      link_tables TEXT,
      display_columns TEXT
    );
    INSERT INTO data_tables VALUES
      ('gandal_2022_bulk_de_per_region', 'Gandal 2022 Bulk', 'gene_symbol:gandal_2022_bulk_de_per_region__gene:target', 'gene_symbol'),
      ('shi_2026_deseq2', 'Shi 2026 Mouse', 'perturbation:shi_2026_deseq2__perturbation_gene:perturbed,gene:shi_2026_deseq2__gene:target', 'perturbation,gene,cell_type,log2fc,pval_adj');

    CREATE TABLE gandal_2022_bulk_de_per_region (
      id INTEGER PRIMARY KEY,
      gene_symbol TEXT,
      wholecortex_asd_logfc REAL, wholecortex_asd_fdr REAL,
      wholecortex_dup15q_logfc REAL, wholecortex_dup15q_fdr REAL,
      asd_ba9_logfc REAL, asd_ba9_fdr REAL, dup15q_ba9_logfc REAL, dup15q_ba9_fdr REAL,
      asd_ba44_45_logfc REAL, asd_ba44_45_fdr REAL, dup15q_ba44_45_logfc REAL, dup15q_ba44_45_fdr REAL,
      asd_ba4_6_logfc REAL, asd_ba4_6_fdr REAL, dup15q_ba4_6_logfc REAL, dup15q_ba4_6_fdr REAL,
      asd_ba24_logfc REAL, asd_ba24_fdr REAL, dup15q_ba24_logfc REAL, dup15q_ba24_fdr REAL,
      asd_ba3_1_2_5_logfc REAL, asd_ba3_1_2_5_fdr REAL, dup15q_ba3_1_2_5_logfc REAL, dup15q_ba3_1_2_5_fdr REAL,
      asd_ba7_logfc REAL, asd_ba7_fdr REAL, dup15q_ba7_logfc REAL, dup15q_ba7_fdr REAL,
      asd_ba39_40_logfc REAL, asd_ba39_40_fdr REAL, dup15q_ba39_40_logfc REAL, dup15q_ba39_40_fdr REAL,
      asd_ba41_42_22_logfc REAL, asd_ba41_42_22_fdr REAL, dup15q_ba41_42_22_logfc REAL, dup15q_ba41_42_22_fdr REAL,
      asd_ba20_37_logfc REAL, asd_ba20_37_fdr REAL, dup15q_ba20_37_logfc REAL, dup15q_ba20_37_fdr REAL,
      asd_ba38_logfc REAL, asd_ba38_fdr REAL, dup15q_ba38_logfc REAL, dup15q_ba38_fdr REAL,
      asd_ba17_logfc REAL, asd_ba17_fdr REAL, dup15q_ba17_logfc REAL, dup15q_ba17_fdr REAL
    );
    INSERT INTO gandal_2022_bulk_de_per_region (
      id, gene_symbol, wholecortex_asd_logfc, wholecortex_asd_fdr,
      asd_ba9_logfc, asd_ba9_fdr, asd_ba17_logfc, asd_ba17_fdr
    ) VALUES (10, 'SETD1A', -0.25, 0.01, -0.18, 0.04, -0.42, 0.002);

    CREATE TABLE gandal_2022_bulk_de_per_region__gene (
      central_gene_id INTEGER NOT NULL,
      id INTEGER NOT NULL,
      PRIMARY KEY (central_gene_id, id)
    ) WITHOUT ROWID;
    INSERT INTO gandal_2022_bulk_de_per_region__gene VALUES (1, 10);

    CREATE TABLE shi_2026_deseq2 (
      id INTEGER PRIMARY KEY,
      perturbation TEXT,
      gene TEXT,
      cell_type TEXT,
      log2fc REAL,
      pval REAL,
      pval_adj REAL
    );
    INSERT INTO shi_2026_deseq2 VALUES
      (1, 'Setd1a', 'TargetA', 'Midbrain Glutamatergic', 1.2, 1e-6, 1e-4),
      (2, 'Setd1a', 'TargetB', 'Midbrain Glutamatergic', -0.9, 1e-5, 1e-3),
      (3, 'Setd1a', 'TargetC', 'Midbrain Pons Medulla GABAergic', 0.8, 1e-4, 0.01),
      (4, 'Setd1a', 'TargetD', 'Parvalbumin GABAergic', -0.7, 1e-3, 0.02);

    CREATE TABLE shi_2026_deseq2__perturbation_gene (
      central_gene_id INTEGER NOT NULL,
      id INTEGER NOT NULL,
      PRIMARY KEY (central_gene_id, id)
    ) WITHOUT ROWID;
    INSERT INTO shi_2026_deseq2__perturbation_gene VALUES (1, 1), (1, 2), (1, 3), (1, 4);

    CREATE TABLE shi_2026_deseq2__gene (
      central_gene_id INTEGER NOT NULL,
      id INTEGER NOT NULL,
      PRIMARY KEY (central_gene_id, id)
    ) WITHOUT ROWID;
    INSERT INTO shi_2026_deseq2__gene VALUES (2, 1);
  `);
  db.close();
  return dbPath;
}

describe("GET /api/region-signal", () => {
  const prevRegions = process.env.NEXT_PUBLIC_SSPSYGENE_REGIONS;
  const prevDb = process.env.SSPSYGENE_DATA_DB;
  let fixturePath: string | null = null;

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    if (prevRegions === undefined) delete process.env.NEXT_PUBLIC_SSPSYGENE_REGIONS;
    else process.env.NEXT_PUBLIC_SSPSYGENE_REGIONS = prevRegions;
    if (prevDb === undefined) delete process.env.SSPSYGENE_DATA_DB;
    else process.env.SSPSYGENE_DATA_DB = prevDb;
    if (fixturePath) {
      try {
        fs.unlinkSync(fixturePath);
      } catch {
        /* ignore */
      }
      fixturePath = null;
    }
    vi.restoreAllMocks();
  });

  it("returns 404 when NEXT_PUBLIC_SSPSYGENE_REGIONS is not enabled", async () => {
    delete process.env.NEXT_PUBLIC_SSPSYGENE_REGIONS;
    const { default: handler } = await import("@/pages/api/region-signal");
    const { req, res, result } = mockReqRes("GET", { gene: "SETD1A" });
    await handler(req, res);
    expect(result().status).toBe(404);
  });

  it("returns 400 when gene parameter is missing", async () => {
    process.env.NEXT_PUBLIC_SSPSYGENE_REGIONS = "1";
    const { default: handler } = await import("@/pages/api/region-signal");
    const { req, res, result } = mockReqRes("GET", {});
    await handler(req, res);
    expect(result().status).toBe(400);
  });

  it("returns exact Brodmann stats and separates single-region from multi-region Shi 2026 classes", async () => {
    process.env.NEXT_PUBLIC_SSPSYGENE_REGIONS = "1";
    fixturePath = buildFixtureDb();
    process.env.SSPSYGENE_DATA_DB = fixturePath;

    const { default: handler } = await import("@/pages/api/region-signal");
    const { req, res, result } = mockReqRes("GET", { gene: "SETD1A" });
    await handler(req, res);
    expect(result().status).toBe(200);

    const data = result().body as RegionSignalResponse;
    expect(data.found).toBe(true);
    expect(data.human.inTable).toBe(true);
    expect(data.human.wholeCortex?.asd.log2fc).toBeCloseTo(-0.25);
    expect(data.human.areas.find((a) => a.key === "ba17")?.asd.log2fc).toBeCloseTo(-0.42);

    // Unambiguous Midbrain Glutamatergic (2 DEGs) lands in mouse.regions.midbrain;
    // Midbrain Pons Medulla GABAergic & Parvalbumin GABAergic stay in multiRegionClasses
    // and are NOT added to midbrain's fill count.
    expect(data.mouse.inShi).toBe(true);
    expect(data.mouse.totalDegs).toBe(4);
    expect(data.mouse.regions.midbrain?.nDegs).toBe(2);
    expect(data.mouse.regions.hindbrain).toBeUndefined();
    expect(data.mouse.multiRegionClasses.map((c) => c.cellType)).toEqual([
      "Midbrain Pons Medulla GABAergic",
      "Parvalbumin GABAergic",
    ]);
  });

  it("supports perturbed+target pair queries cleanly without conflating single-gene measured DE", async () => {
    process.env.NEXT_PUBLIC_SSPSYGENE_REGIONS = "1";
    fixturePath = buildFixtureDb();
    process.env.SSPSYGENE_DATA_DB = fixturePath;

    const { default: handler } = await import("@/pages/api/region-signal");
    const { req, res, result } = mockReqRes("GET", {
      perturbed: "SETD1A",
      target: "TARGETA",
    });
    await handler(req, res);
    expect(result().status).toBe(200);

    const data = result().body as RegionSignalResponse;
    expect(data.found).toBe(true);
    expect(data.pair?.totalHits).toBe(1);
    expect(data.pair?.regions.midbrain?.log2fc).toBeCloseTo(1.2);
    expect(data.pair?.regions.midbrain?.minFdr).toBeCloseTo(1e-4);
  });
});
