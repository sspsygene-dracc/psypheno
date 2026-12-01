// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { NextApiRequest, NextApiResponse } from "next";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

interface MockRes extends NextApiResponse {
  _status: number;
  _json: unknown;
  _headers: Record<string, string>;
}

function mockReq(
  query: Record<string, string | string[]>,
  method = "GET",
): NextApiRequest {
  return {
    method,
    body: {},
    query,
    headers: {},
    cookies: {},
  } as unknown as NextApiRequest;
}

function mockRes(): MockRes {
  const res: Partial<MockRes> & {
    _status: number;
    _json: unknown;
    _headers: Record<string, string>;
  } = {
    _status: 0,
    _json: undefined,
    _headers: {},
  };
  res.status = function (code: number) {
    this._status = code;
    return this as MockRes;
  };
  res.json = function (body: unknown) {
    this._json = body;
    return this as MockRes;
  };
  res.setHeader = function (name: string, value: string | number | string[]) {
    this._headers[name.toLowerCase()] = String(value);
    return this as MockRes;
  };
  return res as MockRes;
}

describe("api/combined-pvalues", () => {
  const created: string[] = [];

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    delete process.env.SSPSYGENE_DATA_DB;
    delete process.env.SSPSYGENE_META_DB;
    while (created.length) {
      const p = created.pop()!;
      try {
        fs.unlinkSync(p);
      } catch {
        /* ignore */
      }
    }
  });

  function createFixtureDb(): string {
    const dbPath = path.join(
      os.tmpdir(),
      `sspsygene-combined-pvalues-${process.pid}-${Math.random().toString(36).slice(2)}.db`,
    );
    created.push(dbPath);
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE central_gene (
        id INTEGER PRIMARY KEY,
        human_symbol TEXT,
        mouse_symbols TEXT,
        candidate_human_orthologs TEXT,
        kind TEXT DEFAULT 'gene'
      );
      CREATE TABLE data_tables (
        id INTEGER PRIMARY KEY,
        table_name TEXT,
        short_label TEXT,
        medium_label TEXT,
        long_label TEXT,
        description TEXT,
        pvalue_column TEXT,
        fdr_column TEXT,
        link_tables TEXT,
        field_labels TEXT,
        assay TEXT,
        condition TEXT,
        organism_key TEXT,
        effect_column TEXT
      );
      CREATE TABLE multi_ds (
        id INTEGER PRIMARY KEY,
        asd_p_value REAL,
        scz_p_value REAL,
        bd_p_value REAL,
        asd_fdr REAL,
        scz_fdr REAL,
        bd_fdr REAL
      );
      CREATE TABLE multi_ds_link (
        id INTEGER,
        central_gene_id INTEGER
      );
      CREATE TABLE single_ds (
        id INTEGER PRIMARY KEY,
        pvalue REAL,
        fdr REAL
      );
      CREATE TABLE single_ds_link (
        id INTEGER,
        central_gene_id INTEGER
      );
    `);

    db.exec(`
      INSERT INTO central_gene (id, human_symbol, mouse_symbols, candidate_human_orthologs) VALUES
        (1, 'GENE1', NULL, NULL),
        (2, 'GENE2', NULL, NULL),
        (3, 'GENE3', NULL, NULL);

      INSERT INTO data_tables (
        id, table_name, short_label, medium_label, long_label, description,
        pvalue_column, fdr_column, link_tables, field_labels, assay, condition, organism_key, effect_column
      ) VALUES
        (
          1, 'multi_ds', 'multi_ds', 'Multi DS', 'Multi DS Long', 'desc',
          'asd_p_value,scz_p_value,bd_p_value',
          'asd_fdr,scz_fdr,bd_fdr',
          'gene:multi_ds_link:target',
          NULL, 'perturbation_deg', 'asd', 'human', NULL
        ),
        (
          2, 'single_ds', 'single_ds', 'Single DS', 'Single DS Long', 'desc',
          'pvalue', 'fdr',
          'gene:single_ds_link:target',
          NULL, 'perturbation_deg', 'asd', 'human', NULL
        );

      -- Gene 1: best p-value & FDR in first column (0.5 / 0.9 in later columns)
      INSERT INTO multi_ds VALUES (10, 1e-6, 0.5, 0.9, 1e-4, 0.6, 0.95);
      INSERT INTO multi_ds_link VALUES (10, 1);

      -- Gene 2: best p-value & FDR in middle column, last column NULL
      INSERT INTO multi_ds VALUES (20, 0.8, 2e-5, NULL, 0.85, 3e-3, NULL);
      INSERT INTO multi_ds_link VALUES (20, 2);

      -- Gene 3: all NULL p-values and FDRs
      INSERT INTO multi_ds VALUES (30, NULL, NULL, NULL, NULL, NULL, NULL);
      INSERT INTO multi_ds_link VALUES (30, 3);

      -- Single-column sanity check for Gene 1 across two rows
      INSERT INTO single_ds VALUES (100, 0.25, 0.5), (101, 4e-4, 8e-3);
      INSERT INTO single_ds_link VALUES (100, 1), (101, 1);
    `);

    db.close();
    return dbPath;
  }

  it("computes bestPvalue and bestFdr across all columns of multi-column tables", async () => {
    process.env.SSPSYGENE_DATA_DB = createFixtureDb();
    const { default: handler } = await import("@/pages/api/combined-pvalues");

    // Gene 1: best in first column + single-column table check
    const res1 = mockRes();
    await handler(mockReq({ centralGeneId: "1", direction: "target" }), res1);
    expect(res1._status).toBe(200);
    const body1 = res1._json as {
      contributingTables: Array<{
        tableName: string;
        bestPvalue: number | null;
        bestFdr: number | null;
        rowCount: number;
      }>;
    };
    const multi1 = body1.contributingTables.find((t) => t.tableName === "multi_ds");
    const single1 = body1.contributingTables.find((t) => t.tableName === "single_ds");
    expect(multi1?.bestPvalue).toBeCloseTo(1e-6, 12);
    expect(multi1?.bestFdr).toBeCloseTo(1e-4, 12);
    expect(single1?.rowCount).toBe(2);
    expect(single1?.bestPvalue).toBeCloseTo(4e-4, 12);
    expect(single1?.bestFdr).toBeCloseTo(8e-3, 12);

    // Gene 2: best in middle column with NULL last column
    const res2 = mockRes();
    await handler(mockReq({ centralGeneId: "2", direction: "target" }), res2);
    expect(res2._status).toBe(200);
    const body2 = res2._json as {
      contributingTables: Array<{
        tableName: string;
        bestPvalue: number | null;
        bestFdr: number | null;
      }>;
    };
    const multi2 = body2.contributingTables.find((t) => t.tableName === "multi_ds");
    expect(multi2?.bestPvalue).toBeCloseTo(2e-5, 12);
    expect(multi2?.bestFdr).toBeCloseTo(3e-3, 12);

    // Gene 3: all NULL p-values and FDRs
    const res3 = mockRes();
    await handler(mockReq({ centralGeneId: "3", direction: "target" }), res3);
    expect(res3._status).toBe(200);
    const body3 = res3._json as {
      contributingTables: Array<{
        tableName: string;
        bestPvalue: number | null;
        bestFdr: number | null;
      }>;
    };
    const multi3 = body3.contributingTables.find((t) => t.tableName === "multi_ds");
    expect(multi3?.bestPvalue).toBeNull();
    expect(multi3?.bestFdr).toBeNull();
  });

  it("enforces strict query coercion for centralGeneId and metaAnalysisOnly", async () => {
    process.env.SSPSYGENE_DATA_DB = createFixtureDb();
    const { default: handler } = await import("@/pages/api/combined-pvalues");

    for (const badId of ["", "1.5", " 1", "-1", "abc"]) {
      const res = mockRes();
      await handler(mockReq({ centralGeneId: badId }), res);
      expect(res._status).toBe(400);
    }

    for (const badBool of ["1", "0", "yes", "FALSE", ""]) {
      const res = mockRes();
      await handler(
        mockReq({ centralGeneId: "1", metaAnalysisOnly: badBool }),
        res,
      );
      expect(res._status).toBe(400);
    }

    const okFalse = mockRes();
    await handler(
      mockReq({ centralGeneId: "1", metaAnalysisOnly: "false" }),
      okFalse,
    );
    expect(okFalse._status).toBe(200);
  });

  it("reads combinedPvalues and filters contributingTables from attached -meta.db when metaAnalysisOnly is true", async () => {
    const dbPath = createFixtureDb();
    const mainDb = new Database(dbPath);
    mainDb.exec(`
      CREATE TABLE pert_ds (
        id INTEGER PRIMARY KEY,
        pvalue REAL,
        fdr REAL
      );
      CREATE TABLE pert_ds_link (
        id INTEGER,
        central_gene_id INTEGER
      );
      INSERT INTO data_tables (
        id, table_name, short_label, medium_label, long_label, description,
        pvalue_column, fdr_column, link_tables, field_labels, assay, condition, organism_key, effect_column
      ) VALUES (
        3, 'pert_ds', 'pert_ds', 'Pert DS', 'Pert DS Long', 'desc',
        'pvalue', 'fdr',
        'gene:pert_ds_link:perturbed',
        NULL, 'perturbation_deg', 'asd', 'human', NULL
      );
      INSERT INTO pert_ds VALUES (200, 3e-5, 6e-4);
      INSERT INTO pert_ds_link VALUES (200, 1);
    `);
    mainDb.close();

    const metaPath = dbPath.replace(/\.db$/, "-meta.db");
    created.push(metaPath);
    const metaDb = new Database(metaPath);
    metaDb.exec(`
      CREATE TABLE meta_analysis_info (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO meta_analysis_info VALUES ('built_at', '2026-11-30T00:00:00Z');

      CREATE TABLE combined_pvalue_groups (
        table_name TEXT,
        source_table_names TEXT,
        assay_filter TEXT,
        condition_filter TEXT,
        organism_filter TEXT,
        direction TEXT,
        regulation TEXT
      );
      INSERT INTO combined_pvalue_groups VALUES
        ('gene_combined_pvalues_target', 'multi_ds', NULL, NULL, NULL, 'target', 'any'),
        ('gene_combined_pvalues_perturbed', 'pert_ds', NULL, NULL, NULL, 'perturbed', 'any');

      CREATE TABLE gene_combined_pvalues_target (
        central_gene_id INTEGER PRIMARY KEY,
        fisher_pvalue REAL,
        fisher_fdr REAL,
        cauchy_pvalue REAL,
        cauchy_fdr REAL,
        hmp_pvalue REAL,
        hmp_fdr REAL,
        num_tables INTEGER,
        num_pvalues INTEGER
      );
      INSERT INTO gene_combined_pvalues_target VALUES
        (1, 1e-6, 5e-5, 2e-6, 6e-5, 3e-6, 7e-5, 1, 1);

      CREATE TABLE gene_combined_pvalues_perturbed (
        central_gene_id INTEGER PRIMARY KEY,
        fisher_pvalue REAL,
        fisher_fdr REAL,
        cauchy_pvalue REAL,
        cauchy_fdr REAL,
        hmp_pvalue REAL,
        hmp_fdr REAL,
        num_tables INTEGER,
        num_pvalues INTEGER
      );
      INSERT INTO gene_combined_pvalues_perturbed VALUES
        (1, 3e-5, 8e-4, 4e-5, 9e-4, 5e-5, 1e-3, 1, 1);
    `);
    metaDb.close();

    process.env.SSPSYGENE_DATA_DB = dbPath;
    const { default: handler } = await import("@/pages/api/combined-pvalues");

    // Target direction: metaAnalysisOnly restricts contributingTables to source_table_names ('multi_ds'),
    // excluding 'single_ds' even though 'single_ds' also has rows for Gene 1.
    const resTarget = mockRes();
    await handler(
      mockReq({ centralGeneId: "1", direction: "target", metaAnalysisOnly: "true" }),
      resTarget,
    );
    expect(resTarget._status).toBe(200);
    const bodyTarget = resTarget._json as {
      combinedPvalues: {
        fisher: number;
        fisherFdr: number;
        cauchy: number;
        hmp: number;
        numTables: number;
        numPvalues: number;
      } | null;
      contributingTables: Array<{ tableName: string; bestPvalue: number | null }>;
    };
    expect(bodyTarget.combinedPvalues?.fisher).toBeCloseTo(1e-6, 12);
    expect(bodyTarget.combinedPvalues?.cauchy).toBeCloseTo(2e-6, 12);
    expect(bodyTarget.combinedPvalues?.hmp).toBeCloseTo(3e-6, 12);
    expect(bodyTarget.combinedPvalues?.numTables).toBe(1);
    expect(bodyTarget.contributingTables.map((t) => t.tableName)).toEqual(["multi_ds"]);

    // Perturbed direction: reads gene_combined_pvalues_perturbed from attached meta DB.
    const resPert = mockRes();
    await handler(
      mockReq({ centralGeneId: "1", direction: "perturbed", metaAnalysisOnly: "true" }),
      resPert,
    );
    expect(resPert._status).toBe(200);
    const bodyPert = resPert._json as {
      combinedPvalues: { fisher: number; numTables: number } | null;
      contributingTables: Array<{ tableName: string; bestPvalue: number | null }>;
    };
    expect(bodyPert.combinedPvalues?.fisher).toBeCloseTo(3e-5, 12);
    expect(bodyPert.combinedPvalues?.numTables).toBe(1);
    expect(bodyPert.contributingTables.map((t) => t.tableName)).toEqual(["pert_ds"]);
    expect(bodyPert.contributingTables[0]?.bestPvalue).toBeCloseTo(3e-5, 12);
  });
});
