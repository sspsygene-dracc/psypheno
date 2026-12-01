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

interface TableResponseRow {
  rank: number;
  central_gene_id: number;
  human_symbol: string;
  method_pvalue: number | null;
  num_tables: number;
  num_pvalues: number;
  gene_flags: string | null;
  llm_summary: string | null;
  gene_description: string | null;
}

interface TableResponse {
  rows: TableResponseRow[];
  totalRows: number;
  page: number;
  pageSize: number;
  method: string;
  metaUnavailable?: boolean;
  noTable?: boolean;
  numSourceTables?: number;
  message?: string;
}

describe("api/combined-pvalues-table", () => {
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

  function createMainDb(withOptionalTables = true): string {
    const dbPath = path.join(
      os.tmpdir(),
      `sspsygene-cp-table-${process.pid}-${Math.random().toString(36).slice(2)}.db`,
    );
    created.push(dbPath);
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE central_gene (
        id INTEGER PRIMARY KEY,
        human_symbol TEXT
      );
      INSERT INTO central_gene (id, human_symbol) VALUES
        (1, 'CHD8'),
        (2, 'CHD2'),
        (3, 'SCN2A'),
        (4, 'HSPA1A'),
        (5, 'LINC001'),
        (6, 'MALAT1'),
        (7, 'FOXP1');
    `);
    if (withOptionalTables) {
      db.exec(`
        CREATE TABLE llm_gene_results (
          central_gene_id INTEGER PRIMARY KEY,
          pubmed_links TEXT,
          summary TEXT,
          search_date TEXT,
          status TEXT
        );
        INSERT INTO llm_gene_results VALUES
          (1, '["12345"]', 'CHD8 chromatin remodeler', '2026-01-01', 'done');

        CREATE TABLE gene_descriptions (
          central_gene_id INTEGER PRIMARY KEY,
          description TEXT
        );
        INSERT INTO gene_descriptions VALUES
          (1, 'Chromodomain helicase DNA binding protein 8');
      `);
    }
    db.close();
    return dbPath;
  }

  function createMetaDb(mainDbPath: string): string {
    const metaPath = mainDbPath.replace(/\.db$/, "-meta.db");
    created.push(metaPath);
    const meta = new Database(metaPath);
    meta.exec(`
      CREATE TABLE meta_analysis_info (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO meta_analysis_info VALUES ('built_at', '2026-11-30T00:00:00Z');

      CREATE TABLE combined_pvalue_groups (
        table_name TEXT,
        source_table_names TEXT,
        assay_filter TEXT,
        condition_filter TEXT,
        organism_filter TEXT,
        direction TEXT,
        regulation TEXT,
        num_source_tables INTEGER
      );
      INSERT INTO combined_pvalue_groups VALUES
        ('gene_combined_pvalues_target', 'ds1,ds2', NULL, NULL, NULL, 'target', 'any', 2),
        ('gene_combined_pvalues_target_up', 'ds1,ds2', NULL, NULL, NULL, 'target', 'up', 2),
        ('gene_combined_pvalues_target_down', 'ds1,ds2', NULL, NULL, NULL, 'target', 'down', 2),
        ('gene_combined_pvalues_perturbed', 'ds1,ds2', NULL, NULL, NULL, 'perturbed', 'any', 2),
        ('cp_target_bulk_rna', 'ds1,ds2', 'bulk_rna', NULL, NULL, 'target', 'any', 2),
        (NULL, 'ds1', 'single_assay', NULL, NULL, 'target', 'any', 1);

      CREATE TABLE gene_combined_pvalues_target (
        central_gene_id INTEGER PRIMARY KEY,
        fisher_pvalue REAL,
        cauchy_pvalue REAL,
        hmp_pvalue REAL,
        num_tables INTEGER,
        num_pvalues INTEGER,
        gene_flags TEXT
      );
      -- Different rankings under HMP, Fisher, Cauchy and diverse gene_flags
      INSERT INTO gene_combined_pvalues_target VALUES
        (1, 1e-4, 1e-5, 1e-6, 4, 8, 'nimh_priority'),
        (2, 1e-8, 1e-3, 1e-4, 3, 6, 'transcription_factor'),
        (3, 1e-5, 1e-7, 1e-5, 5, 9, NULL),
        (4, 1e-9, 1e-9, 1e-9, 4, 7, 'heat_shock'),
        (5, 2e-6, 2e-6, 2e-6, 2, 3, 'non_coding,lncrna'),
        (6, 3e-6, 3e-6, 3e-6, 2, 4, 'non_coding'),
        (7, NULL, NULL, NULL, 2, 2, 'nimh_priority,transcription_factor');

      CREATE TABLE gene_combined_pvalues_target_up (
        central_gene_id INTEGER PRIMARY KEY,
        fisher_pvalue REAL,
        cauchy_pvalue REAL,
        hmp_pvalue REAL,
        num_tables INTEGER,
        num_pvalues INTEGER,
        gene_flags TEXT
      );
      INSERT INTO gene_combined_pvalues_target_up VALUES
        (3, 1e-8, 1e-8, 1e-8, 3, 5, NULL),
        (1, 1e-3, 1e-3, 1e-3, 2, 3, 'nimh_priority');

      CREATE TABLE gene_combined_pvalues_target_down (
        central_gene_id INTEGER PRIMARY KEY,
        fisher_pvalue REAL,
        cauchy_pvalue REAL,
        hmp_pvalue REAL,
        num_tables INTEGER,
        num_pvalues INTEGER,
        gene_flags TEXT
      );
      INSERT INTO gene_combined_pvalues_target_down VALUES
        (2, 5e-7, 5e-7, 5e-7, 2, 4, 'transcription_factor');

      CREATE TABLE gene_combined_pvalues_perturbed (
        central_gene_id INTEGER PRIMARY KEY,
        fisher_pvalue REAL,
        cauchy_pvalue REAL,
        hmp_pvalue REAL,
        num_tables INTEGER,
        num_pvalues INTEGER,
        gene_flags TEXT
      );
      INSERT INTO gene_combined_pvalues_perturbed VALUES
        (7, 1e-10, 1e-10, 1e-10, 6, 12, 'nimh_priority,transcription_factor');

      CREATE TABLE cp_target_bulk_rna (
        central_gene_id INTEGER PRIMARY KEY,
        fisher_pvalue REAL,
        cauchy_pvalue REAL,
        hmp_pvalue REAL,
        num_tables INTEGER,
        num_pvalues INTEGER,
        gene_flags TEXT
      );
      INSERT INTO cp_target_bulk_rna VALUES
        (1, 4e-5, 4e-5, 4e-5, 2, 2, 'nimh_priority');
    `);
    meta.close();
    return metaPath;
  }

  it("returns metaUnavailable: true when the meta DB is absent", async () => {
    process.env.SSPSYGENE_DATA_DB = createMainDb();
    const { default: handler } = await import("@/pages/api/combined-pvalues-table");

    const res = mockRes();
    await handler(mockReq({ page: "1", pageSize: "25" }), res);
    expect(res._status).toBe(200);
    const body = res._json as TableResponse;
    expect(body.metaUnavailable).toBe(true);
    expect(body.rows).toEqual([]);
    expect(body.totalRows).toBe(0);
    expect(res._headers["cache-control"]).toContain("public");
  });

  it("returns noTable: true when a filter group has < 2 source tables or is absent", async () => {
    const dbPath = createMainDb();
    createMetaDb(dbPath);
    process.env.SSPSYGENE_DATA_DB = dbPath;
    const { default: handler } = await import("@/pages/api/combined-pvalues-table");

    const singleRes = mockRes();
    await handler(mockReq({ assayFilter: "single_assay" }), singleRes);
    expect(singleRes._status).toBe(200);
    const singleBody = singleRes._json as TableResponse;
    expect(singleBody.noTable).toBe(true);
    expect(singleBody.numSourceTables).toBe(1);
    expect(singleBody.rows).toEqual([]);
    expect(singleBody.message).toContain("Only one dataset");

    const missingRes = mockRes();
    await handler(mockReq({ organismFilter: "zebrafish" }), missingRes);
    expect(missingRes._status).toBe(200);
    const missingBody = missingRes._json as TableResponse;
    expect(missingBody.noTable).toBe(true);
    expect(missingBody.numSourceTables).toBe(0);
    expect(missingBody.message).toContain("No datasets match");
  });

  it("ranks by fisher / cauchy / hmp and switches direction, regulation, and assay filter", async () => {
    const dbPath = createMainDb(true);
    createMetaDb(dbPath);
    process.env.SSPSYGENE_DATA_DB = dbPath;
    const { default: handler } = await import("@/pages/api/combined-pvalues-table");

    // HMP ascending (hide heat_shock so id 4 is excluded)
    const hmpRes = mockRes();
    await handler(mockReq({ method: "hmp", hideFlags: "heat_shock" }), hmpRes);
    expect(hmpRes._status).toBe(200);
    const hmpBody = hmpRes._json as TableResponse;
    expect(hmpBody.rows.map((r) => r.human_symbol)).toEqual([
      "CHD8",
      "LINC001",
      "MALAT1",
      "SCN2A",
      "CHD2",
      "FOXP1",
    ]);
    // NULL method_pvalue sorts last
    expect(hmpBody.rows[hmpBody.rows.length - 1]?.human_symbol).toBe("FOXP1");
    expect(hmpBody.rows[0]?.llm_summary).toBe("CHD8 chromatin remodeler");
    expect(hmpBody.rows[0]?.gene_description).toBe(
      "Chromodomain helicase DNA binding protein 8",
    );

    // Fisher ascending puts CHD2 (1e-8) first
    const fisherRes = mockRes();
    await handler(mockReq({ method: "fisher", hideFlags: "heat_shock" }), fisherRes);
    expect((fisherRes._json as TableResponse).rows[0]?.human_symbol).toBe("CHD2");

    // Cauchy ascending puts SCN2A (1e-7) first
    const cauchyRes = mockRes();
    await handler(mockReq({ method: "cauchy", hideFlags: "heat_shock" }), cauchyRes);
    expect((cauchyRes._json as TableResponse).rows[0]?.human_symbol).toBe("SCN2A");

    // Direction: perturbed
    const pertRes = mockRes();
    await handler(mockReq({ direction: "perturbed" }), pertRes);
    expect((pertRes._json as TableResponse).rows.map((r) => r.human_symbol)).toEqual([
      "FOXP1",
    ]);

    // Regulation: up vs down
    const upRes = mockRes();
    await handler(mockReq({ regulation: "up" }), upRes);
    expect((upRes._json as TableResponse).rows.map((r) => r.human_symbol)).toEqual([
      "SCN2A",
      "CHD8",
    ]);

    const downRes = mockRes();
    await handler(mockReq({ regulation: "down" }), downRes);
    expect((downRes._json as TableResponse).rows.map((r) => r.human_symbol)).toEqual([
      "CHD2",
    ]);

    // Filtered group via combined_pvalue_groups
    const assayRes = mockRes();
    await handler(mockReq({ assayFilter: "bulk_rna" }), assayRes);
    expect((assayRes._json as TableResponse).rows.map((r) => r.human_symbol)).toEqual([
      "CHD8",
    ]);
  });

  it("applies biotype, hideFlags, showFlags + showOther filters accurately", async () => {
    const dbPath = createMainDb(false);
    createMetaDb(dbPath);
    process.env.SSPSYGENE_DATA_DB = dbPath;
    const { default: handler } = await import("@/pages/api/combined-pvalues-table");

    // biotype = protein_coding excludes non_coding & lncrna (5, 6)
    const pcRes = mockRes();
    await handler(mockReq({ biotype: "protein_coding" }), pcRes);
    const pcSymbols = (pcRes._json as TableResponse).rows.map((r) => r.human_symbol);
    expect(pcSymbols).not.toContain("LINC001");
    expect(pcSymbols).not.toContain("MALAT1");
    expect(pcSymbols).toContain("CHD8");

    // biotype = non_coding matches both non_coding and non_coding,lncrna
    const ncRes = mockRes();
    await handler(mockReq({ biotype: "non_coding" }), ncRes);
    expect((ncRes._json as TableResponse).rows.map((r) => r.human_symbol)).toEqual([
      "LINC001",
      "MALAT1",
    ]);

    // biotype = lncrna matches only lncrna subset
    const lncRes = mockRes();
    await handler(mockReq({ biotype: "lncrna" }), lncRes);
    expect((lncRes._json as TableResponse).rows.map((r) => r.human_symbol)).toEqual([
      "LINC001",
    ]);

    // showFlags=["nimh_priority"], showOther=false -> only genes with nimh_priority
    const showNimhOnly = mockRes();
    await handler(
      mockReq({ showFlags: "nimh_priority", showOther: "false" }),
      showNimhOnly,
    );
    expect(
      (showNimhOnly._json as TableResponse).rows.map((r) => r.human_symbol),
    ).toEqual(["CHD8", "FOXP1"]);

    // Repeated and comma-separated showFlags/hideFlags both work
    const commaShow = mockRes();
    await handler(
      mockReq({
        showFlags: "nimh_priority,transcription_factor",
        showOther: "false",
        hideFlags: ["heat_shock"],
      }),
      commaShow,
    );
    expect(
      (commaShow._json as TableResponse).rows.map((r) => r.human_symbol),
    ).toEqual(["CHD8", "CHD2", "FOXP1"]);

    const repeatedShow = mockRes();
    await handler(
      mockReq({
        showFlags: ["nimh_priority", "transcription_factor"],
        showOther: "false",
        hideFlags: "heat_shock",
      }),
      repeatedShow,
    );
    expect(
      (repeatedShow._json as TableResponse).rows.map((r) => r.human_symbol),
    ).toEqual(["CHD8", "CHD2", "FOXP1"]);

    // showFlags="", showOther="true" -> explicit empty showFlags yields [] (not default)
    const onlyOther = mockRes();
    await handler(mockReq({ showFlags: "", showOther: "true" }), onlyOther);
    const otherSymbols = (onlyOther._json as TableResponse).rows.map(
      (r) => r.human_symbol,
    );
    expect(otherSymbols).toEqual(["HSPA1A", "LINC001", "MALAT1", "SCN2A"]);

    // showFlags="", showOther="false" -> nothing selected -> 0 rows
    const emptyShow = mockRes();
    await handler(mockReq({ showFlags: "", showOther: "false" }), emptyShow);
    expect((emptyShow._json as TableResponse).totalRows).toBe(0);
    expect((emptyShow._json as TableResponse).rows).toEqual([]);

    // Strict queryBool rejects non-"true"/"false" values
    for (const badBool of ["1", "0", "FALSE", ""]) {
      const badRes = mockRes();
      await handler(mockReq({ showOther: badBool }), badRes);
      expect(badRes._status).toBe(400);
    }
  });

  it("preserves original ranks under geneSearch prefix filter and paginates properly", async () => {
    const dbPath = createMainDb(false);
    createMetaDb(dbPath);
    process.env.SSPSYGENE_DATA_DB = dbPath;
    const { default: handler } = await import("@/pages/api/combined-pvalues-table");

    // Under HMP with no hides: 1=HSPA1A (1e-9), 2=CHD8 (1e-6), 3=LINC001 (2e-6), 4=MALAT1 (3e-6), 5=SCN2A (1e-5), 6=CHD2 (1e-4)
    const searchRes = mockRes();
    await handler(mockReq({ method: "hmp", geneSearch: "CHD" }), searchRes);
    expect(searchRes._status).toBe(200);
    const searchBody = searchRes._json as TableResponse;
    expect(searchBody.totalRows).toBe(2);
    expect(searchBody.rows.map((r) => ({ s: r.human_symbol, rank: r.rank }))).toEqual([
      { s: "CHD8", rank: 2 },
      { s: "CHD2", rank: 6 },
    ]);

    // Pagination: page 2, pageSize 2
    const pageRes = mockRes();
    await handler(mockReq({ method: "hmp", page: "2", pageSize: "2" }), pageRes);
    const pageBody = pageRes._json as TableResponse;
    expect(pageBody.totalRows).toBe(7);
    expect(pageBody.page).toBe(2);
    expect(pageBody.pageSize).toBe(2);
    expect(pageBody.rows.map((r) => r.rank)).toEqual([3, 4]);
    expect(pageBody.rows.map((r) => r.human_symbol)).toEqual(["LINC001", "MALAT1"]);
  });
});
