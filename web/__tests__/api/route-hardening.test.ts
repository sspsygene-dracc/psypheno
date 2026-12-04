// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { NextApiRequest, NextApiResponse } from "next";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ALL_CONTROLS_SENTINEL_ID } from "@/lib/gene-query";

interface MockRes extends NextApiResponse {
  _status: number;
  _json: unknown;
  _headers: Record<string, string>;
  _ended: boolean;
}

function mockReq(opts: {
  method?: string;
  query?: Record<string, unknown>;
  body?: unknown;
}): NextApiRequest {
  return {
    method: opts.method ?? "GET",
    query: opts.query ?? {},
    body: opts.body,
    headers: {},
    cookies: {},
  } as unknown as NextApiRequest;
}

function mockRes(): MockRes {
  const res: Partial<MockRes> & {
    _status: number;
    _json: unknown;
    _headers: Record<string, string>;
    _ended: boolean;
  } = {
    _status: 0,
    _json: undefined,
    _headers: {},
    _ended: false,
  };
  res.status = function (code: number) {
    this._status = code;
    return this as MockRes;
  };
  res.json = function (body: unknown) {
    this._json = body;
    return this as MockRes;
  };
  res.end = function () {
    this._ended = true;
    return this as MockRes;
  };
  res.setHeader = function (name: string, value: string | number | string[]) {
    this._headers[name.toLowerCase()] = String(value);
    return this as MockRes;
  };
  return res as MockRes;
}

function tmpDbPath(tag: string): string {
  return path.join(
    os.tmpdir(),
    `sspsygene-hardening-${tag}-${process.pid}-${Math.random().toString(36).slice(2)}.db`,
  );
}

describe("API route hardening", () => {
  const created: string[] = [];
  const prevRegions = process.env.NEXT_PUBLIC_SSPSYGENE_REGIONS;

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    delete process.env.SSPSYGENE_DATA_DB;
    delete process.env.SSPSYGENE_META_DB;
    delete process.env.SSPSYGENE_OVERVIEW_DB;
    if (prevRegions === undefined) {
      delete process.env.NEXT_PUBLIC_SSPSYGENE_REGIONS;
    } else {
      process.env.NEXT_PUBLIC_SSPSYGENE_REGIONS = prevRegions;
    }
    vi.restoreAllMocks();
    while (created.length) {
      try {
        fs.unlinkSync(created.pop()!);
      } catch {
        /* ignore */
      }
    }
  });

  it("enforces HTTP methods and emits RFC 9110 Allow headers across all 21 API routes", async () => {
    process.env.NEXT_PUBLIC_SSPSYGENE_REGIONS = "1";

    const getRoutes: Array<[string, () => Promise<{ default: (req: NextApiRequest, res: NextApiResponse) => Promise<unknown> }>]> = [
      ["all-genes", () => import("@/pages/api/all-genes")],
      ["assay-types", () => import("@/pages/api/assay-types")],
      ["collated-cell", () => import("@/pages/api/collated-cell")],
      ["collated-matrix", () => import("@/pages/api/collated-matrix")],
      ["combined-pvalues-table", () => import("@/pages/api/combined-pvalues-table")],
      ["combined-pvalues", () => import("@/pages/api/combined-pvalues")],
      ["dataset-changelog", () => import("@/pages/api/dataset-changelog")],
      ["dataset-data", () => import("@/pages/api/dataset-data")],
      ["dataset-significant-rows", () => import("@/pages/api/dataset-significant-rows")],
      ["dataset-tables-with-pvalues", () => import("@/pages/api/dataset-tables-with-pvalues")],
      ["effect-distribution", () => import("@/pages/api/effect-distribution")],
      ["full-datasets", () => import("@/pages/api/full-datasets")],
      ["gene-pair-data", () => import("@/pages/api/gene-pair-data")],
      ["gene-pair-exists", () => import("@/pages/api/gene-pair-exists")],
      ["gene-regions", () => import("@/pages/api/gene-regions")],
      ["gene-table-page", () => import("@/pages/api/gene-table-page")],
      ["modalities", () => import("@/pages/api/modalities")],
      ["publications", () => import("@/pages/api/publications")],
      ["region-genes", () => import("@/pages/api/region-genes")],
      ["region-signal", () => import("@/pages/api/region-signal")],
      ["search-text", () => import("@/pages/api/search-text")],
    ];

    for (const [name, loader] of getRoutes) {
      const { default: handler } = await loader();
      for (const badMethod of ["POST", "DELETE"]) {
        const res = mockRes();
        await handler(mockReq({ method: badMethod }), res);
        expect(res._status, `${name} on ${badMethod}`).toBe(405);
        expect(res._headers["allow"], `${name} Allow header`).toBe("GET");
      }
    }

    const { default: downloadHandler } = await import("@/pages/api/download/[...path]");
    const dlRes = mockRes();
    await downloadHandler(mockReq({ method: "POST" }), dlRes);
    expect(dlRes._status).toBe(405);
    expect(dlRes._headers["allow"]).toBe("GET, HEAD");
  });

  it("escapes LIKE wildcards %, _ in all-genes and combined-pvalues-table", async () => {
    const dbPath = tmpDbPath("like");
    const metaPath = dbPath.replace(/\.db$/, "-meta.db");
    created.push(dbPath, metaPath);

    const db = new Database(dbPath);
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
      CREATE TABLE extra_gene_synonyms (central_gene_id INTEGER, synonym TEXT);
      CREATE TABLE extra_mouse_symbols (central_gene_id INTEGER, symbol TEXT);
      INSERT INTO central_gene VALUES
        (1, 'A%B', NULL, NULL, NULL, 5, 'gene'),
        (2, 'A_B', NULL, NULL, NULL, 4, 'gene'),
        (3, 'AXB', NULL, NULL, NULL, 3, 'gene'),
        (4, 'FOO', NULL, NULL, NULL, 2, 'gene');
    `);
    db.close();

    const meta = new Database(metaPath);
    meta.exec(`
      CREATE TABLE meta_analysis_info (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE gene_combined_pvalues_target (
        central_gene_id INTEGER PRIMARY KEY,
        fisher_pvalue REAL,
        cauchy_pvalue REAL,
        hmp_pvalue REAL,
        num_tables INTEGER,
        num_pvalues INTEGER,
        gene_flags TEXT
      );
      INSERT INTO gene_combined_pvalues_target VALUES
        (1, 0.01, 0.01, 0.01, 2, 2, NULL),
        (2, 0.02, 0.02, 0.02, 2, 2, NULL),
        (3, 0.03, 0.03, 0.03, 2, 2, NULL),
        (4, 0.04, 0.04, 0.04, 2, 2, NULL);
    `);
    meta.close();

    process.env.SSPSYGENE_DATA_DB = dbPath;
    const { default: allGenesHandler } = await import("@/pages/api/all-genes");
    const { default: cpTableHandler } = await import("@/pages/api/combined-pvalues-table");

    const agPct = mockRes();
    await allGenesHandler(mockReq({ method: "GET", query: { q: "%" } }), agPct);
    expect(agPct._status).toBe(200);
    expect((agPct._json as { genes: unknown[] }).genes).toEqual([]);

    const agUnder = mockRes();
    await allGenesHandler(mockReq({ method: "GET", query: { q: "_" } }), agUnder);
    expect(agUnder._status).toBe(200);
    expect((agUnder._json as { genes: unknown[] }).genes).toEqual([]);

    const agEsc = mockRes();
    await allGenesHandler(mockReq({ method: "GET", query: { q: "A_" } }), agEsc);
    expect(agEsc._status).toBe(200);
    expect(
      (agEsc._json as { genes: Array<{ humanSymbol: string }> }).genes.map(
        (g) => g.humanSymbol,
      ),
    ).toEqual(["A_B"]);

    const cpEsc = mockRes();
    await cpTableHandler(
      mockReq({ method: "GET", query: { geneSearch: "A_" } }),
      cpEsc,
    );
    expect(cpEsc._status).toBe(200);
    const cpBody = cpEsc._json as {
      rows: Array<{ human_symbol: string }>;
      totalRows: number;
    };
    expect(cpBody.totalRows).toBe(1);
    expect(cpBody.rows.map((r) => r.human_symbol)).toEqual(["A_B"]);
  });

  it("enforces Zod bounds while allowing id=0, -1 sentinel, and 36184145114839", async () => {
    const dbPath = tmpDbPath("zod");
    created.push(dbPath);
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE central_gene (id INTEGER PRIMARY KEY, human_symbol TEXT, mouse_symbols TEXT, candidate_human_orthologs TEXT, kind TEXT DEFAULT 'gene');
      CREATE TABLE data_tables (
        id INTEGER PRIMARY KEY,
        table_name TEXT,
        short_label TEXT,
        medium_label TEXT,
        long_label TEXT,
        description TEXT,
        source TEXT,
        assay TEXT,
        condition TEXT,
        organism TEXT,
        organism_key TEXT,
        field_labels TEXT,
        column_labels TEXT,
        gene_columns TEXT,
        display_columns TEXT,
        scalar_columns TEXT,
        link_tables TEXT,
        pvalue_column TEXT,
        fdr_column TEXT,
        effect_column TEXT,
        deploy_to TEXT,
        publication_first_author TEXT,
        publication_last_author TEXT,
        publication_year INTEGER,
        publication_journal TEXT,
        publication_doi TEXT,
        publication_pmid TEXT
      );
      CREATE TABLE ds (id INTEGER PRIMARY KEY, gene TEXT, p REAL);
      CREATE TABLE ds_lt (id INTEGER, central_gene_id INTEGER);
      INSERT INTO central_gene (id, human_symbol, kind) VALUES
        (0, 'A1BG', 'gene'),
        (36184145114839, 'BIG_ID', 'gene'),
        (99, 'CTL1', 'control');
      INSERT INTO data_tables (
        id, table_name, gene_columns, display_columns, scalar_columns, link_tables, pvalue_column
      ) VALUES (1, 'ds', 'gene', 'gene,p', 'p', 'gene:ds_lt:perturbed', 'p');
      INSERT INTO ds VALUES (1, 'A1BG', 0.01), (2, 'BIG_ID', 0.02), (3, 'CTL1', 0.03);
      INSERT INTO ds_lt VALUES (1, 0), (2, 36184145114839), (3, 99);
    `);
    db.close();

    process.env.SSPSYGENE_DATA_DB = dbPath;

    const { default: datasetData } = await import("@/pages/api/dataset-data");
    const { default: geneTablePage } = await import("@/pages/api/gene-table-page");
    const { default: genePairData } = await import("@/pages/api/gene-pair-data");
    const { default: genePairExists } = await import("@/pages/api/gene-pair-exists");
    const { default: combinedPvalues } = await import("@/pages/api/combined-pvalues");
    const { default: combinedPvaluesTable } = await import("@/pages/api/combined-pvalues-table");
    const { default: datasetSigRows } = await import("@/pages/api/dataset-significant-rows");

    // Fractional / out-of-range page rejected with 400
    for (const badPage of [0, 1.5, 10_000_000]) {
      const r1 = mockRes();
      await datasetData(mockReq({ query: { tableName: "ds", page: String(badPage) } }), r1);
      expect(r1._status).toBe(400);

      const r2 = mockRes();
      await geneTablePage(
        mockReq({
          method: "GET",
          query: { tableName: "ds", page: String(badPage), perturbedCentralGeneId: "0" },
        }),
        r2,
      );
      expect(r2._status).toBe(400);

      const r3 = mockRes();
      await combinedPvaluesTable(
        mockReq({ method: "GET", query: { page: String(badPage) } }),
        r3,
      );
      expect(r3._status).toBe(400);

      const r4 = mockRes();
      await datasetSigRows(
        mockReq({
          method: "GET",
          query: { tableName: "ds", page: String(badPage), filterBy: "pvalue", sortBy: "pvalue" },
        }),
        r4,
      );
      expect(r4._status).toBe(400);
    }

    // Oversized strings / arrays rejected with 400
    const rBigFilters = mockRes();
    await datasetData(
      mockReq({ query: { tableName: "ds", filters: "x".repeat(8193) } }),
      rBigFilters,
    );
    expect(rBigFilters._status).toBe(400);

    const rBigHide = mockRes();
    await combinedPvaluesTable(
      mockReq({
        method: "GET",
        query: { hideFlags: Array(11).fill("heat_shock") },
      }),
      rBigHide,
    );
    expect(rBigHide._status).toBe(400);

    const rBigSym = mockRes();
    await genePairExists(
      mockReq({
        method: "GET",
        query: { perturbedSymbol: "A".repeat(129) },
      }),
      rBigSym,
    );
    expect(rBigSym._status).toBe(400);

    // Invalid IDs (-2, 1.5) rejected; 0, -1 sentinel, and 36184145114839 accepted
    for (const badId of ["-2", "1.5", " 0"]) {
      const rBad1 = mockRes();
      await genePairData(
        mockReq({
          method: "GET",
          query: { perturbedCentralGeneId: badId },
        }),
        rBad1,
      );
      expect(rBad1._status).toBe(400);

      const rBad2 = mockRes();
      await geneTablePage(
        mockReq({
          method: "GET",
          query: { tableName: "ds", page: "1", perturbedCentralGeneId: badId },
        }),
        rBad2,
      );
      expect(rBad2._status).toBe(400);
    }

    for (const validId of [0, ALL_CONTROLS_SENTINEL_ID, 36184145114839]) {
      const rOkPair = mockRes();
      await genePairData(
        mockReq({
          method: "GET",
          query: { perturbedCentralGeneId: String(validId) },
        }),
        rOkPair,
      );
      expect(rOkPair._status).toBe(200);
      expect((rOkPair._json as { results: unknown[] }).results).toHaveLength(1);

      const rOkPage = mockRes();
      await geneTablePage(
        mockReq({
          method: "GET",
          query: { tableName: "ds", page: "1", perturbedCentralGeneId: String(validId) },
        }),
        rOkPage,
      );
      expect(rOkPage._status).toBe(200);
      expect((rOkPage._json as { rows: unknown[] }).rows).toHaveLength(1);
    }

    // Empty optional ID must normalize to null (not 0), and empty required ID must 400
    const rEmptyPair = mockRes();
    await genePairData(
      mockReq({ method: "GET", query: { perturbedCentralGeneId: "" } }),
      rEmptyPair,
    );
    expect(rEmptyPair._status).toBe(200);
    expect((rEmptyPair._json as { perturbedCentralGeneId: number | null }).perturbedCentralGeneId).toBeNull();
    expect((rEmptyPair._json as { results: unknown[] }).results).toEqual([]);

    const rEmptyCp = mockRes();
    await combinedPvalues(
      mockReq({ method: "GET", query: { centralGeneId: "" } }),
      rEmptyCp,
    );
    expect(rEmptyCp._status).toBe(400);

    const rCp0 = mockRes();
    await combinedPvalues(
      mockReq({ method: "GET", query: { centralGeneId: "0" } }),
      rCp0,
    );
    expect(rCp0._status).toBe(200);
  });

  it("returns 400 (never 500) for malformed tableName in dataset-data and 404 for unknown valid names", async () => {
    const dbPath = tmpDbPath("dsdata");
    created.push(dbPath);
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE data_tables (
        table_name TEXT,
        display_columns TEXT, scalar_columns TEXT, description TEXT,
        short_label TEXT, medium_label TEXT, long_label TEXT,
        links TEXT, categories TEXT, source TEXT, assay TEXT,
        field_labels TEXT, column_labels TEXT, organism TEXT,
        gene_columns TEXT, link_tables TEXT, pvalue_column TEXT, fdr_column TEXT,
        publication_first_author TEXT, publication_last_author TEXT,
        publication_year INTEGER, publication_journal TEXT,
        publication_doi TEXT, publication_pmid TEXT
      );
    `);
    db.close();

    process.env.SSPSYGENE_DATA_DB = dbPath;
    const { default: datasetData } = await import("@/pages/api/dataset-data");

    for (const bad of ["bad-name", "foo;DROP", "a b"]) {
      const res = mockRes();
      await datasetData(mockReq({ query: { tableName: bad } }), res);
      expect(res._status).toBe(400);
    }

    const missing = mockRes();
    await datasetData(mockReq({ query: { tableName: "missing_tbl" } }), missing);
    expect(missing._status).toBe(404);
  });

  it("never sets public Cache-Control on 500 errors in gene-pair-exists and gene-regions", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.NEXT_PUBLIC_SSPSYGENE_REGIONS = "1";
    delete process.env.SSPSYGENE_DATA_DB; // causes getDb() to throw inside try/catch

    const { default: genePairExists } = await import("@/pages/api/gene-pair-exists");
    const { default: geneRegions } = await import("@/pages/api/gene-regions");

    const r1 = mockRes();
    await genePairExists(
      mockReq({
        method: "GET",
        query: { perturbedSymbol: "TP53", targetSymbol: "BRCA1" },
      }),
      r1,
    );
    expect(r1._status).toBe(500);
    expect(r1._headers["cache-control"]).toBeUndefined();

    const r2 = mockRes();
    await geneRegions(
      mockReq({ method: "GET", query: { perturbed: "TP53" } }),
      r2,
    );
    expect(r2._status).toBe(500);
    expect(r2._headers["cache-control"]).toBeUndefined();
  });

  it("handles collated-matrix mode availability flags, missing overview_matrix_info, unknown condition, and lazy expanded prepare", async () => {
    const mainPath = tmpDbPath("cm-main");
    const ovPath = mainPath.replace(/\.db$/, "-overview.db");
    created.push(mainPath, ovPath);

    const main = new Database(mainPath);
    main.exec(`
      CREATE TABLE data_tables (
        table_name TEXT,
        medium_label TEXT,
        source TEXT,
        gene_species TEXT,
        organism_key TEXT
      );
      INSERT INTO data_tables VALUES ('ds1', 'Doe 2024 - Desc', 'Doe 2024', 'human', 'human');
      CREATE TABLE modalities (key TEXT, label TEXT, assay_types TEXT, always_show INTEGER, sort_order INTEGER);
      INSERT INTO modalities VALUES ('deg', 'DEGs', '["perturbation_deg"]', 1, 1);
    `);
    main.close();

    // Summary-only overview DB (no collated tables, no overview_matrix_info, no expanded tables!)
    const ov = new Database(ovPath);
    ov.exec(`
      CREATE TABLE overview_matrix_genes (central_gene_id INTEGER, human_symbol TEXT);
      INSERT INTO overview_matrix_genes VALUES (1, 'TP53');
      CREATE TABLE overview_matrix_summary_columns (
        source_table TEXT, modality_key TEXT, column_prefix TEXT,
        source_label TEXT, base_metric TEXT, sig_rule TEXT, n_readouts_total INTEGER
      );
      INSERT INTO overview_matrix_summary_columns VALUES ('ds1', 'deg', 'd', 'Doe 2024', 'fdr', 'fdr<0.05', 100);
      CREATE TABLE overview_matrix_summary_cells (
        source_table TEXT, central_gene_id INTEGER, n_sig INTEGER, n_measured INTEGER, best_value REAL
      );
      INSERT INTO overview_matrix_summary_cells VALUES ('ds1', 1, 9, 100, 0.001);
    `);
    ov.close();

    process.env.SSPSYGENE_DATA_DB = mainPath;
    const { default: collatedMatrix } = await import("@/pages/api/collated-matrix");

    const rSum = mockRes();
    await collatedMatrix(mockReq({ query: { mode: "summary" } }), rSum);
    expect(rSum._status).toBe(200);
    const sumMeta = (rSum._json as { meta: { summaryAvailable: boolean; collatedAvailable: boolean } }).meta;
    expect(sumMeta.summaryAvailable).toBe(true);
    expect(sumMeta.collatedAvailable).toBe(false);

    // Fallback when requesting unavailable collated mode preserves summaryAvailable
    const rNoCol = mockRes();
    await collatedMatrix(mockReq({ query: { mode: "collated" } }), rNoCol);
    expect(rNoCol._status).toBe(200);
    const noColMeta = (rNoCol._json as { meta: { summaryAvailable: boolean; collatedAvailable: boolean; materialized: boolean } }).meta;
    expect(noColMeta.summaryAvailable).toBe(true);
    expect(noColMeta.collatedAvailable).toBe(false);
    expect(noColMeta.materialized).toBe(true);

    // Now test collated-only DB + condition unknown guard in expanded mode
    vi.resetModules();
    const ov2 = new Database(ovPath);
    ov2.exec(`
      DROP TABLE overview_matrix_summary_columns;
      DROP TABLE overview_matrix_summary_cells;
      CREATE TABLE overview_matrix_collated_groups (collate_group TEXT, label TEXT, studies TEXT);
      INSERT INTO overview_matrix_collated_groups VALUES ('deg', 'DEGs', '[{"study":"s1","label":"Doe 2024"}]');
      CREATE TABLE overview_matrix_collated_columns (
        collate_group TEXT, target_gene_id INTEGER, label TEXT, sum_k INTEGER, n_studies INTEGER, sort_rank INTEGER
      );
      INSERT INTO overview_matrix_collated_columns VALUES ('deg', 2, 'BRCA1', 1, 1, 1);
      CREATE TABLE overview_matrix_collated_cells (
        collate_group TEXT, target_gene_id INTEGER, central_gene_id INTEGER,
        k INTEGER, n INTEGER, n_up INTEGER, n_down INTEGER, n_inferred INTEGER
      );
      INSERT INTO overview_matrix_collated_cells VALUES ('deg', 2, 1, 1, 1, 1, 0, 0);
    `);
    ov2.close();

    const { default: collatedMatrix2 } = await import("@/pages/api/collated-matrix");
    const rCol = mockRes();
    await collatedMatrix2(mockReq({ query: { mode: "collated" } }), rCol);
    expect(rCol._status).toBe(200);
    const colMeta = (rCol._json as { meta: { summaryAvailable: boolean; collatedAvailable: boolean } }).meta;
    expect(colMeta.collatedAvailable).toBe(true);
    expect(colMeta.summaryAvailable).toBe(false);

    // Expanded mode with unknown condition in overview_matrix_condition_cells
    vi.resetModules();
    const ov3 = new Database(ovPath);
    ov3.exec(`
      CREATE TABLE overview_matrix_summary_columns (
        source_table TEXT, modality_key TEXT, column_prefix TEXT,
        source_label TEXT, base_metric TEXT, sig_rule TEXT, n_readouts_total INTEGER
      );
      INSERT INTO overview_matrix_summary_columns VALUES ('ds1', 'deg', 'd', 'Doe 2024', 'fdr', 'fdr<0.05', 100);
      CREATE TABLE overview_matrix_expansions (modality_key TEXT, column_prefix TEXT);
      INSERT INTO overview_matrix_expansions VALUES ('deg', 'd');
      CREATE TABLE overview_matrix_expanded_columns (
        modality_key TEXT, source_table TEXT, source_label TEXT, column_value TEXT,
        n_sig_groups INTEGER, metric TEXT, metric_domain TEXT, column_is_gene INTEGER, sort_rank INTEGER
      );
      CREATE TABLE overview_matrix_expanded_cells (
        modality_key TEXT, source_table TEXT, central_gene_id INTEGER, column_value TEXT, value REAL
      );
      CREATE TABLE overview_matrix_condition_columns (
        source_table TEXT, condition TEXT, label TEXT, n_readouts_total INTEGER, sort_rank INTEGER
      );
      INSERT INTO overview_matrix_condition_columns VALUES ('ds1', 'known_cond', 'Known', 10, 1);
      CREATE TABLE overview_matrix_condition_cells (
        source_table TEXT, central_gene_id INTEGER, condition TEXT, n_sig INTEGER, n_measured INTEGER
      );
      INSERT INTO overview_matrix_condition_cells VALUES ('ds1', 1, 'known_cond', 3, 10), ('ds1', 1, 'stray_cond', 2, 10);
    `);
    ov3.close();

    const { default: collatedMatrix3 } = await import("@/pages/api/collated-matrix");
    const rExp = mockRes();
    await collatedMatrix3(mockReq({ query: { mode: "expanded" } }), rExp);
    expect(rExp._status).toBe(200);
    const expGenes = (rExp._json as { genes: Array<{ cells: Record<string, unknown> }> }).genes;
    const keys = Object.keys(expGenes[0].cells);
    expect(keys).toEqual(["d:ds1:__condition__:1"]);
    expect(keys.some((k) => k.endsWith(":undefined"))).toBe(false);
  });

  it("resolves gene-pair-exists case-insensitively and prefers exact mouse-only symbols", async () => {
    const dbPath = tmpDbPath("gpe");
    created.push(dbPath);
    const db = new Database(dbPath);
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
      CREATE TABLE extra_mouse_symbols (central_gene_id INTEGER, symbol TEXT);
      CREATE TABLE extra_gene_synonyms (central_gene_id INTEGER, synonym TEXT);
      CREATE TABLE data_tables (table_name TEXT, link_tables TEXT);
      CREATE TABLE pair_p (id INTEGER, central_gene_id INTEGER);
      CREATE TABLE pair_t (id INTEGER, central_gene_id INTEGER);

      INSERT INTO central_gene VALUES
        (1, 'FOXG1-AS1', NULL, NULL, NULL, 10, 'gene'),
        (2, 'FOXG1', NULL, NULL, NULL, 2, 'gene'),
        (3, 'ADH1A', NULL, NULL, NULL, 10, 'gene'),
        (4, NULL, 'Adh1', NULL, NULL, 1, 'gene');
      INSERT INTO extra_mouse_symbols VALUES (4, 'Adh1');
      INSERT INTO data_tables VALUES ('pair_ds', 'p:pair_p:perturbed,t:pair_t:target');
      INSERT INTO pair_p VALUES (100, 2);
      INSERT INTO pair_t VALUES (100, 4);
    `);
    db.close();

    process.env.SSPSYGENE_DATA_DB = dbPath;
    const { default: genePairExists } = await import("@/pages/api/gene-pair-exists");

    const rHit = mockRes();
    await genePairExists(
      mockReq({
        method: "GET",
        query: { perturbedSymbol: "foxg1", targetSymbol: "adh1" },
      }),
      rHit,
    );
    expect(rHit._status).toBe(200);
    expect(rHit._json).toEqual({ exists: true });

    // Confirm FOXG1-AS1 + ADH1A alone do not match.
    const rMiss = mockRes();
    await genePairExists(
      mockReq({
        method: "GET",
        query: { perturbedSymbol: "FOXG1-AS1", targetSymbol: "ADH1A" },
      }),
      rMiss,
    );
    expect(rMiss._status).toBe(200);
    expect(rMiss._json).toEqual({ exists: false });
  });

  it("sanitizes grp.table_name in combined-pvalues and combined-pvalues-table", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const dbPath = tmpDbPath("cp-san");
    const metaPath = dbPath.replace(/\.db$/, "-meta.db");
    created.push(dbPath, metaPath);

    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE central_gene (id INTEGER PRIMARY KEY, human_symbol TEXT, mouse_symbols TEXT, candidate_human_orthologs TEXT, kind TEXT DEFAULT 'gene');
      CREATE TABLE data_tables (
        id INTEGER PRIMARY KEY, table_name TEXT, short_label TEXT, medium_label TEXT,
        long_label TEXT, description TEXT, pvalue_column TEXT, fdr_column TEXT,
        link_tables TEXT, field_labels TEXT, assay TEXT, condition TEXT,
        organism_key TEXT, effect_column TEXT
      );
      INSERT INTO central_gene VALUES (1, 'TP53', NULL, NULL, 'gene');
    `);
    db.close();

    const meta = new Database(metaPath);
    meta.exec(`
      CREATE TABLE meta_analysis_info (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE combined_pvalue_groups (
        table_name TEXT, source_table_names TEXT, assay_filter TEXT,
        condition_filter TEXT, organism_filter TEXT, direction TEXT,
        regulation TEXT, num_source_tables INTEGER
      );
      INSERT INTO combined_pvalue_groups VALUES
        ('bad;table', '', 'perturbation_deg', NULL, NULL, 'target', 'any', 2);
    `);
    meta.close();

    process.env.SSPSYGENE_DATA_DB = dbPath;
    const { default: combinedPvalues } = await import("@/pages/api/combined-pvalues");
    const { default: combinedPvaluesTable } = await import("@/pages/api/combined-pvalues-table");

    const r1 = mockRes();
    await combinedPvalues(
      mockReq({
        method: "GET",
        query: {
          centralGeneId: "1",
          assayFilter: "perturbation_deg",
          metaAnalysisOnly: "true",
        },
      }),
      r1,
    );
    expect(r1._status).toBe(200);
    expect(errSpy).toHaveBeenCalled();

    errSpy.mockClear();
    const r2 = mockRes();
    await combinedPvaluesTable(
      mockReq({
        method: "GET",
        query: { assayFilter: "perturbation_deg" },
      }),
      r2,
    );
    expect(r2._status).toBe(500);
    expect(errSpy).toHaveBeenCalled();
  });

  it("handles trailing commas in pvalue_column / fdr_column in dataset-significant-rows", async () => {
    const dbPath = tmpDbPath("dsr");
    created.push(dbPath);

    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE data_tables (
        table_name TEXT, short_label TEXT, medium_label TEXT, long_label TEXT,
        pvalue_column TEXT, fdr_column TEXT, effect_column TEXT,
        field_labels TEXT, column_labels TEXT, display_columns TEXT,
        scalar_columns TEXT, gene_columns TEXT, link_tables TEXT
      );
      CREATE TABLE sig_ds (id INTEGER PRIMARY KEY, gene TEXT, pval REAL, fdr REAL);
      INSERT INTO data_tables VALUES (
        'sig_ds', 'sig_ds', 'Sig DS', 'Sig DS Long',
        'pval, ', 'fdr, ', NULL, NULL, NULL, 'gene,pval,fdr', 'pval,fdr', 'gene', NULL
      );
      INSERT INTO sig_ds VALUES (1, 'TP53', 0.001, 0.01);
    `);
    db.close();

    process.env.SSPSYGENE_DATA_DB = dbPath;
    const { default: dsrHandler } = await import("@/pages/api/dataset-significant-rows");

    const res = mockRes();
    await dsrHandler(
      mockReq({
        method: "GET",
        query: { tableName: "sig_ds", filterBy: "pvalue", sortBy: "fdr" },
      }),
      res,
    );
    expect(res._status).toBe(200);
    expect((res._json as { totalRows: number }).totalRows).toBe(1);
  });
});
