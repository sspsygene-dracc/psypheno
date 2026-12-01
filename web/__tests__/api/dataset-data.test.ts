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

function mockReq(query: Record<string, unknown> = {}, method = "GET"): NextApiRequest {
  return {
    method,
    query,
    body: undefined,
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

interface DatasetDataResponse {
  tableName: string;
  page: number;
  pageSize: number;
  totalPages: number;
  totalRows: number;
  rows: Array<Record<string, unknown>>;
  sortBy: string | null;
  sortMode: string;
  fieldLabels: Record<string, string> | null;
  columnLabels: Record<string, string> | null;
  perturbedGeneColumns: string[];
  geneColumns: string[];
  displayColumns: string[];
  scalarColumns: string[];
}

describe("api/dataset-data", () => {
  const created: string[] = [];

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    delete process.env.SSPSYGENE_DATA_DB;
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
      `sspsygene-dataset-data-${process.pid}-${Math.random().toString(36).slice(2)}.db`,
    );
    created.push(dbPath);
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE data_tables (
        table_name TEXT,
        display_columns TEXT,
        scalar_columns TEXT,
        description TEXT,
        short_label TEXT,
        medium_label TEXT,
        long_label TEXT,
        links TEXT,
        categories TEXT,
        source TEXT,
        assay TEXT,
        field_labels TEXT,
        column_labels TEXT,
        organism TEXT,
        gene_columns TEXT,
        link_tables TEXT,
        pvalue_column TEXT,
        fdr_column TEXT,
        publication_first_author TEXT,
        publication_last_author TEXT,
        publication_year INTEGER,
        publication_journal TEXT,
        publication_doi TEXT,
        publication_pmid TEXT
      );

      CREATE TABLE test_ds (
        id INTEGER PRIMARY KEY,
        perturbed_gene TEXT,
        target_gene TEXT,
        logfc REAL,
        pvalue REAL,
        fdr REAL
      );

      CREATE TABLE bad_json_ds (
        id INTEGER PRIMARY KEY,
        gene TEXT,
        pvalue REAL
      );

      INSERT INTO data_tables VALUES (
        'test_ds',
        'perturbed_gene,target_gene,logfc,pvalue,fdr',
        'logfc,pvalue,fdr',
        'Test dataset',
        'Test DS',
        'Doe 2025 - Test DS',
        'Long Test DS',
        '[{"label":"GEO","url":"https://example.org/geo"}]',
        'cat1, cat2',
        'Doe 2025',
        'perturbation_deg, bulk_rna',
        '{"logfc":"Log2 Fold Change"}',
        '{"target_gene":"Target"}',
        'Human',
        'perturbed_gene,target_gene',
        'perturbed-gene:lt_p:perturbed,target_gene:lt_t:target',
        'pvalue',
        'fdr',
        'Doe, J.',
        'Smith, A.',
        2025,
        'Nature',
        '10.1000/test',
        '123456'
      );

      INSERT INTO data_tables (
        table_name, display_columns, scalar_columns, field_labels, column_labels,
        gene_columns, link_tables, pvalue_column, fdr_column
      ) VALUES (
        'bad_json_ds',
        'gene,pvalue',
        'pvalue',
        '{not-valid-json',
        '{also-broken',
        'gene',
        NULL,
        'pvalue',
        NULL
      );
    `);

    const insertRow = db.prepare(
      "INSERT INTO test_ds (id, perturbed_gene, target_gene, logfc, pvalue, fdr) VALUES (?, ?, ?, ?, ?, ?)",
    );
    // 13 rows: 12 with numeric values + 1 NULL row to verify NULLS LAST sorting and 2-page pagination
    const fixtures: Array<[number, string, string, number | null, number | null, number | null]> = [
      [1, "FOXG1", "BDNF", -2.5, 1e-5, 5e-4],
      [2, "FOXG1", "SCN2A", 3.1, 2e-4, 2e-3],
      [3, "CHD8", "NRXN1", 0.4, 0.05, 0.2],
      [4, "CHD8", "SYNGAP1", -1.2, 5e-4, 4e-3],
      [5, "SHANK3", "GRIN2B", 0.8, 0.01, 0.08],
      [6, "SHANK3", "HOMER1", -0.2, 0.5, 0.8],
      [7, "MECP2", "DLG4", 1.9, 1e-4, 1e-3],
      [8, "MECP2", "ARC", -4.0, 2e-6, 1e-4],
      [9, "TCF4", "KCNQ2", 0.1, 0.9, 0.99],
      [10, "TCF4", "CACNA1C", -0.7, 0.02, 0.1],
      [11, "ARID1B", "GAD1", 2.2, 3e-4, 3e-3],
      [12, "ARID1B", "GAD2", -1.5, 8e-4, 6e-3],
      [13, "NOPVAL", "UNTESTED", null, null, null],
    ];
    for (const r of fixtures) insertRow.run(...r);

    db.exec("INSERT INTO bad_json_ds VALUES (1, 'G1', 0.01), (2, 'G2', NULL);");
    db.close();
    return dbPath;
  }

  it("returns 404 for unknown tableName", async () => {
    process.env.SSPSYGENE_DATA_DB = createFixtureDb();
    const { default: handler } = await import("@/pages/api/dataset-data");

    const res = mockRes();
    await handler(mockReq({ tableName: "no_such_table" }), res);
    expect(res._status).toBe(404);
  });

  it("applies default FDR ascending sort (nulls last), parses metadata, and clamps out-of-range page", async () => {
    process.env.SSPSYGENE_DATA_DB = createFixtureDb();
    const { default: handler } = await import("@/pages/api/dataset-data");

    const res1 = mockRes();
    await handler(mockReq({ tableName: "test_ds" }), res1);
    expect(res1._status).toBe(200);
    const body1 = res1._json as DatasetDataResponse;
    expect(body1.sortBy).toBe("fdr");
    expect(body1.sortMode).toBe("asc");
    expect(body1.totalRows).toBe(13);
    expect(body1.totalPages).toBe(2);
    expect(body1.page).toBe(1);
    expect(body1.rows).toHaveLength(10);
    expect(body1.rows[0]?.target_gene).toBe("ARC");
    expect(body1.fieldLabels).toEqual({ logfc: "Log2 Fold Change" });
    expect(body1.columnLabels).toEqual({ target_gene: "Target" });
    expect(body1.perturbedGeneColumns).toEqual(["perturbed_gene"]);

    // Page beyond totalPages clamps to page 2, and NULL FDR row is last
    const resClamped = mockRes();
    await handler(mockReq({ tableName: "test_ds", page: "99" }), resClamped);
    expect(resClamped._status).toBe(200);
    const body2 = resClamped._json as DatasetDataResponse;
    expect(body2.page).toBe(2);
    expect(body2.rows).toHaveLength(3);
    expect(body2.rows[2]?.target_gene).toBe("UNTESTED");
  });

  it("supports explicit sortBy + sortMode (asc, desc, asc_abs, desc_abs) and non-scalar abs fallback", async () => {
    process.env.SSPSYGENE_DATA_DB = createFixtureDb();
    const { default: handler } = await import("@/pages/api/dataset-data");

    // desc_abs on scalar logfc puts -4.0 first
    const resAbs = mockRes();
    await handler(
      mockReq({ tableName: "test_ds", sortBy: "logfc", sortMode: "desc_abs" }),
      resAbs,
    );
    expect(resAbs._status).toBe(200);
    const absBody = resAbs._json as DatasetDataResponse;
    expect(absBody.sortBy).toBe("logfc");
    expect(absBody.sortMode).toBe("desc_abs");
    expect(absBody.rows[0]?.logfc).toBe(-4.0);
    expect(absBody.rows[1]?.logfc).toBe(3.1);

    // asc_abs on scalar logfc puts 0.1 first
    const resAscAbs = mockRes();
    await handler(
      mockReq({ tableName: "test_ds", sortBy: "logfc", sortMode: "asc_abs" }),
      resAscAbs,
    );
    expect((resAscAbs._json as DatasetDataResponse).rows[0]?.logfc).toBe(0.1);

    // Non-scalar column requested with desc_abs falls back to desc
    const resNonScalar = mockRes();
    await handler(
      mockReq({ tableName: "test_ds", sortBy: "target_gene", sortMode: "desc_abs" }),
      resNonScalar,
    );
    expect((resNonScalar._json as DatasetDataResponse).sortMode).toBe("desc");
    expect((resNonScalar._json as DatasetDataResponse).rows[0]?.target_gene).toBe("UNTESTED");
  });

  it("applies JSON numeric and substring filters and handles malformed label JSON", async () => {
    process.env.SSPSYGENE_DATA_DB = createFixtureDb();
    const { default: handler } = await import("@/pages/api/dataset-data");

    const resNum = mockRes();
    await handler(
      mockReq({
        tableName: "test_ds",
        filters: JSON.stringify({ pvalue: "<0.001" }),
      }),
      resNum,
    );
    expect(resNum._status).toBe(200);
    const numBody = resNum._json as DatasetDataResponse;
    expect(numBody.totalRows).toBe(7);
    expect(numBody.totalPages).toBe(1);

    const resSub = mockRes();
    await handler(
      mockReq({
        tableName: "test_ds",
        filters: JSON.stringify({ perturbed_gene: "FOXG", pvalue: "<0.001" }),
      }),
      resSub,
    );
    expect(resSub._status).toBe(200);
    const subBody = resSub._json as DatasetDataResponse;
    expect(subBody.totalRows).toBe(2);
    expect(subBody.rows.map((r) => r.target_gene)).toEqual(["BDNF", "SCN2A"]);

    // Table with no fdr_column defaults to pvalue ascending and nulls malformed label JSON
    const resBadJson = mockRes();
    await handler(mockReq({ tableName: "bad_json_ds" }), resBadJson);
    expect(resBadJson._status).toBe(200);
    const badBody = resBadJson._json as DatasetDataResponse;
    expect(badBody.sortBy).toBe("pvalue");
    expect(badBody.fieldLabels).toBeNull();
    expect(badBody.columnLabels).toBeNull();
  });
});

describe("api/gene-regions not_perturbed_reason", () => {
  const created: string[] = [];
  const prevRegions = process.env.NEXT_PUBLIC_SSPSYGENE_REGIONS;

  beforeEach(() => {
    vi.resetModules();
    process.env.NEXT_PUBLIC_SSPSYGENE_REGIONS = "1";
  });

  afterEach(() => {
    delete process.env.SSPSYGENE_DATA_DB;
    if (prevRegions === undefined) {
      delete process.env.NEXT_PUBLIC_SSPSYGENE_REGIONS;
    } else {
      process.env.NEXT_PUBLIC_SSPSYGENE_REGIONS = prevRegions;
    }
    while (created.length) {
      const p = created.pop()!;
      try {
        fs.unlinkSync(p);
      } catch {
        /* ignore */
      }
    }
  });

  it("prefers non-null DB not_perturbed_reason and falls back to NOT_PERTURBED_TABLES", async () => {
    const dbWithCol = path.join(
      os.tmpdir(),
      `sspsygene-gr-with-${process.pid}-${Math.random().toString(36).slice(2)}.db`,
    );
    created.push(dbWithCol);
    const db1 = new Database(dbWithCol);
    db1.exec(`
      CREATE TABLE central_gene (
        id INTEGER PRIMARY KEY, human_symbol TEXT, mouse_symbols TEXT,
        human_synonyms TEXT, mouse_synonyms TEXT, num_datasets INTEGER, kind TEXT DEFAULT 'gene'
      );
      CREATE TABLE extra_mouse_symbols (central_gene_id INTEGER, symbol TEXT);
      CREATE TABLE extra_gene_synonyms (central_gene_id INTEGER, synonym TEXT);
      CREATE TABLE data_tables (
        table_name TEXT, link_tables TEXT, display_columns TEXT, not_perturbed_reason TEXT
      );
      CREATE TABLE fleck_2023_organoid_grn (id INTEGER PRIMARY KEY, tf TEXT);
      CREATE TABLE lt_fleck (id INTEGER, central_gene_id INTEGER);
      CREATE TABLE custom_grn (id INTEGER PRIMARY KEY, tf TEXT);
      CREATE TABLE lt_custom (id INTEGER, central_gene_id INTEGER);
      CREATE TABLE real_pert (id INTEGER PRIMARY KEY, gene TEXT);
      CREATE TABLE lt_real (id INTEGER, central_gene_id INTEGER);

      INSERT INTO central_gene VALUES (1, 'FOXG1', NULL, NULL, NULL, 3, 'gene');
      INSERT INTO fleck_2023_organoid_grn VALUES (1, 'FOXG1');
      INSERT INTO lt_fleck VALUES (1, 1);
      INSERT INTO custom_grn VALUES (1, 'FOXG1');
      INSERT INTO lt_custom VALUES (1, 1);
      INSERT INTO real_pert VALUES (1, 'FOXG1');
      INSERT INTO lt_real VALUES (1, 1);

      INSERT INTO data_tables VALUES
        ('fleck_2023_organoid_grn', 'tf:lt_fleck:perturbed', 'tf', NULL),
        ('custom_grn', 'tf:lt_custom:perturbed', 'tf', 'custom DB reason'),
        ('real_pert', 'gene:lt_real:perturbed', 'gene', NULL);
    `);
    db1.close();

    process.env.SSPSYGENE_DATA_DB = dbWithCol;
    const { default: handler1 } = await import("@/pages/api/gene-regions");
    const res1 = mockRes();
    await handler1(mockReq({ perturbed: "FOXG1" }), res1);
    expect(res1._status).toBe(200);
    const body1 = res1._json as {
      tables: Array<{ table: string; role: string }>;
      excluded: Array<{ table: string; reason: string }>;
    };
    expect(body1.tables).toEqual([{ table: "real_pert", role: "perturbed" }]);
    expect(body1.excluded).toEqual([
      { table: "custom_grn", reason: "custom DB reason" },
      {
        table: "fleck_2023_organoid_grn",
        reason: expect.stringContaining("Fleck 2023"),
      },
    ]);

    // DB override replaces fallback on fleck_2023_organoid_grn when non-null
    vi.resetModules();
    const dbOverride = new Database(dbWithCol);
    dbOverride
      .prepare("UPDATE data_tables SET not_perturbed_reason = ? WHERE table_name = ?")
      .run("DB override reason", "fleck_2023_organoid_grn");
    dbOverride.close();

    const { default: handlerOverride } = await import("@/pages/api/gene-regions");
    const resOverride = mockRes();
    await handlerOverride(mockReq({ perturbed: "FOXG1" }), resOverride);
    expect(resOverride._status).toBe(200);
    const bodyOverride = resOverride._json as {
      excluded: Array<{ table: string; reason: string }>;
    };
    expect(bodyOverride.excluded).toContainEqual({
      table: "fleck_2023_organoid_grn",
      reason: "DB override reason",
    });

    // Pre-rebuild DB without not_perturbed_reason column falls back to NOT_PERTURBED_TABLES
    vi.resetModules();
    const dbWithoutCol = path.join(
      os.tmpdir(),
      `sspsygene-gr-without-${process.pid}-${Math.random().toString(36).slice(2)}.db`,
    );
    created.push(dbWithoutCol);
    const db2 = new Database(dbWithoutCol);
    db2.exec(`
      CREATE TABLE central_gene (
        id INTEGER PRIMARY KEY, human_symbol TEXT, mouse_symbols TEXT,
        human_synonyms TEXT, mouse_synonyms TEXT, num_datasets INTEGER, kind TEXT DEFAULT 'gene'
      );
      CREATE TABLE extra_mouse_symbols (central_gene_id INTEGER, symbol TEXT);
      CREATE TABLE extra_gene_synonyms (central_gene_id INTEGER, synonym TEXT);
      CREATE TABLE data_tables (table_name TEXT, link_tables TEXT, display_columns TEXT);
      CREATE TABLE fleck_2023_organoid_grn (id INTEGER PRIMARY KEY, tf TEXT);
      CREATE TABLE lt_fleck (id INTEGER, central_gene_id INTEGER);
      INSERT INTO central_gene VALUES (1, 'FOXG1', NULL, NULL, NULL, 1, 'gene');
      INSERT INTO fleck_2023_organoid_grn VALUES (1, 'FOXG1');
      INSERT INTO lt_fleck VALUES (1, 1);
      INSERT INTO data_tables VALUES ('fleck_2023_organoid_grn', 'tf:lt_fleck:perturbed', 'tf');
    `);
    db2.close();

    process.env.SSPSYGENE_DATA_DB = dbWithoutCol;
    const { default: handler2 } = await import("@/pages/api/gene-regions");
    const res2 = mockRes();
    await handler2(mockReq({ perturbed: "FOXG1" }), res2);
    expect(res2._status).toBe(200);
    const body2 = res2._json as {
      tables: Array<{ table: string }>;
      excluded: Array<{ table: string; reason: string }>;
    };
    expect(body2.tables).toEqual([]);
    expect(body2.excluded).toEqual([
      {
        table: "fleck_2023_organoid_grn",
        reason: expect.stringContaining("Fleck 2023"),
      },
    ]);
  });
});
