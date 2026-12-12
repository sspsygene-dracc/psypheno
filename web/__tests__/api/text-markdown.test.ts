// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { NextApiRequest, NextApiResponse } from "next";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

interface MockRes extends NextApiResponse {
  _status: number;
  _body: string;
  _json: unknown;
  _headers: Record<string, string>;
}

function mockReq(
  query: Record<string, string> = {},
  method = "GET",
): NextApiRequest {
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
    _body: string;
    _json: unknown;
    _headers: Record<string, string>;
  } = {
    _status: 0,
    _body: "",
    _json: undefined,
    _headers: {},
  };
  res.status = function (code: number) {
    this._status = code;
    return this as MockRes;
  };
  res.send = function (body: unknown) {
    this._body = String(body);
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

function buildTestDb(dbPath: string): void {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE build_info (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO build_info VALUES ('build_uuid', '11111111-2222-3333-4444-555555555555');
    INSERT INTO build_info VALUES ('built_at', '2026-12-12T00:00:00Z');

    CREATE TABLE central_gene (
      id INTEGER PRIMARY KEY,
      human_symbol TEXT,
      mouse_symbols TEXT,
      kind TEXT,
      description TEXT
    );
    INSERT INTO central_gene VALUES
      (1, 'SHANK3', 'Shank3', 'gene', 'SH3 and multiple ankyrin repeat domains 3'),
      (2, 'PTEN', 'Pten', 'gene', 'Phosphatase and tensin homolog');

    CREATE TABLE data_tables (
      table_name TEXT PRIMARY KEY,
      short_label TEXT,
      medium_label TEXT,
      long_label TEXT,
      description TEXT,
      source TEXT,
      assay TEXT,
      organism TEXT,
      organism_key TEXT,
      categories TEXT,
      links TEXT,
      display_columns TEXT,
      scalar_columns TEXT,
      gene_columns TEXT,
      gene_species TEXT,
      link_tables TEXT,
      pvalue_column TEXT,
      fdr_column TEXT,
      effect_column TEXT,
      field_labels TEXT,
      column_labels TEXT,
      publication_title TEXT,
      publication_first_author TEXT,
      publication_last_author TEXT,
      publication_author_count INTEGER,
      publication_authors TEXT,
      publication_year INTEGER,
      publication_journal TEXT,
      publication_doi TEXT,
      publication_pmid TEXT,
      publication_sspsygene_grants TEXT,
      model_system TEXT,
      anatomy TEXT,
      anatomy_closure TEXT,
      anatomy_column TEXT,
      anatomy_map TEXT,
      anatomy_map_closure TEXT,
      stage TEXT,
      stage_detail TEXT,
      experiment_type TEXT,
      study_kind TEXT
    );

    CREATE TABLE dataset_destinations (table_name TEXT, destination TEXT);
    CREATE TABLE export_files (path TEXT PRIMARY KEY, content_type TEXT, size INTEGER, sha256 TEXT, last_modified INTEGER);
    CREATE TABLE modalities (key TEXT, label TEXT, sort_order INTEGER);
    INSERT INTO modalities VALUES ('behavior', 'Behavioral', 1), ('perturb_seq', 'Perturb-seq', 2);

    INSERT INTO data_tables VALUES (
      'good_beh', 'good_beh', 'Kumar 2026 - Good Behavior', 'Long Good Behavior',
      'Clean behavioral dataset.', 'Zip file', 'behavior', 'Mus musculus', 'mouse',
      'behavior', NULL, 'perturbed_gene,feature,std_effect,p,q_bh', 'std_effect,p,q_bh',
      'perturbed_gene', 'mouse', 'perturbed_gene:good_beh__perturbed_gene:perturbed',
      'p', 'q_bh', 'std_effect',
      '{"perturbed_gene":"Gene","feature":"Feature","std_effect":"Std eff","p":"P","q_bh":"Q"}',
      '{"q_bh":"q (BH)"}',
      'Unpublished Study', 'Kumar Lab', 'Kumar Lab', 1, '["Kumar Lab"]',
      2026, 'unpublished', NULL, NULL, '["RM1MH138309"]',
      'in_vivo', '[{"id":"UBERON:0000955","label":"brain"}]', '["UBERON:0000955"]',
      NULL, NULL, NULL, 'adult', NULL, 'crispr_ko', NULL
    );

    INSERT INTO data_tables VALUES (
      'bad_table', 'bad_table', 'Bad 2026 - Broken Table', NULL,
      'Has out-of-range p-value and missing fieldLabel.', NULL, 'perturbation_deg', 'Homo sapiens', 'human',
      NULL, NULL, 'perturbed_gene,logfc,pval', 'logfc,pval',
      'perturbed_gene', 'human', 'perturbed_gene:bad_table__perturbed_gene:perturbed',
      'pval', NULL, 'logfc',
      '{"perturbed_gene":"Gene"}', NULL,
      'Published Paper', 'Smith, A.', 'Smith, A.', 1, '["Smith, A."]',
      2026, 'Nature', '10.1000/bad', '99999', '[]',
      'ineurons', '[{"id":"UBERON:0000955","label":"brain"}]', '["UBERON:0000955"]',
      NULL, NULL, NULL, 'in_vitro', NULL, 'crispr_ko', NULL
    );

    INSERT INTO dataset_destinations VALUES
      ('good_beh', 'dev'),
      ('bad_table', 'dev'), ('bad_table', 'int'), ('bad_table', 'prod');

    INSERT INTO export_files VALUES ('tables/good_beh.tsv', 'text/tab-separated-values', 1024, 'abc', 0);

    CREATE TABLE good_beh (id INTEGER PRIMARY KEY, perturbed_gene TEXT, feature TEXT, std_effect REAL, p REAL, q_bh REAL);
    INSERT INTO good_beh VALUES
      (1, 'Shank3', 'gait_Speed', -1.25, 0.0005, 0.01),
      (2, 'Pten', 'gait_Speed', 0.45, 0.25, 0.60);
    CREATE TABLE good_beh__perturbed_gene (id INTEGER, central_gene_id INTEGER);
    INSERT INTO good_beh__perturbed_gene VALUES (1, 1), (2, 2);

    CREATE TABLE bad_table (id INTEGER PRIMARY KEY, perturbed_gene TEXT, logfc REAL, pval REAL);
    INSERT INTO bad_table VALUES (1, 'SHANK3', 1.5, 1.5);
    CREATE TABLE bad_table__perturbed_gene (id INTEGER, central_gene_id INTEGER);
    INSERT INTO bad_table__perturbed_gene VALUES (1, 1);
  `);
  db.close();
}

describe("Structured Markdown API endpoints (/api/text/* and /llms.txt)", () => {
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

  function setupDb(): string {
    const dbPath = path.join(
      os.tmpdir(),
      `sspsygene-md-${process.pid}-${Math.random().toString(36).slice(2)}.db`,
    );
    created.push(dbPath);
    buildTestDb(dbPath);
    process.env.SSPSYGENE_DATA_DB = dbPath;
    return dbPath;
  }

  it("renders /llms.txt index with table and gene counts", async () => {
    setupDb();
    const { default: handler } = await import("@/pages/api/llms-txt");
    const res = mockRes();
    await handler(mockReq(), res);
    expect(res._status).toBe(200);
    expect(res._headers["content-type"]).toContain("text/markdown");
    expect(res._body).toContain("**2 tables**");
    expect(res._body).toContain("/api/text/audit");
  });

  it("renders dataset catalog and single-table dossier", async () => {
    setupDb();
    const { default: handler } = await import("@/pages/api/text/dataset");

    const catalogRes = mockRes();
    await handler(mockReq(), catalogRes);
    expect(catalogRes._status).toBe(200);
    expect(catalogRes._body).toContain("`good_beh`");
    expect(catalogRes._body).toContain("`bad_table`");

    const detailRes = mockRes();
    await handler(mockReq({ table: "good_beh" }), detailRes);
    expect(detailRes._status).toBe(200);
    expect(detailRes._body).toContain("# Dataset: `good_beh`");
    expect(detailRes._body).toContain("5/5 documented");
    expect(detailRes._body).toContain("gait_Speed");

    const missingRes = mockRes();
    await handler(mockReq({ table: "does_not_exist" }), missingRes);
    expect(missingRes._status).toBe(404);
  });

  it("renders gene Markdown report across human and mouse ortholog queries", async () => {
    setupDb();
    const { default: handler } = await import("@/pages/api/text/gene");

    const res = mockRes();
    await handler(mockReq({ gene: "Shank3" }), res);
    expect(res._status).toBe(200);
    expect(res._body).toContain("# Gene: SHANK3");
    expect(res._body).toContain("## As Perturbed Gene (2 tables)");
    expect(res._body).toContain("`good_beh`");
    expect(res._body).toContain("gait_Speed");
  });

  it("renders publications, regions, and matrix Markdown views", async () => {
    setupDb();
    const { default: pubHandler } = await import("@/pages/api/text/publications");
    const pubRes = mockRes();
    await pubHandler(mockReq(), pubRes);
    expect(pubRes._status).toBe(200);
    expect(pubRes._body).toContain("10.1000/bad");
    expect(pubRes._body).toContain("`good_beh`");

    const { default: regHandler } = await import("@/pages/api/text/regions");
    const regRes = mockRes();
    await regHandler(mockReq(), regRes);
    expect(regRes._status).toBe(200);
    expect(regRes._body).toContain("# Psypheno Brain Region View Summary");

    const { default: matHandler } = await import("@/pages/api/text/matrix");
    const matRes = mockRes();
    await matHandler(mockReq(), matRes);
    expect(matRes._status).toBe(200);
    expect(matRes._body).toContain("not materialized");
  });

  it("detects out-of-range p-values, missing fieldLabels, and missing exports in /api/text/audit", async () => {
    setupDb();
    const { default: handler } = await import("@/pages/api/text/audit");
    const res = mockRes();
    await handler(mockReq(), res);
    expect(res._status).toBe(200);
    expect(res._body).toContain("**1 PASS**, **0 WARN**, **1 FAIL**");
    expect(res._body).toContain("values outside [0, 1]");
    expect(res._body).toContain("lack fieldLabels");
    expect(res._body).toContain("missing entry in export_files");
  });
});
