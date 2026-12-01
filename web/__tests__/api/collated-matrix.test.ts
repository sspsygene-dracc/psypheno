// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { NextApiRequest, NextApiResponse } from "next";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CollatedMatrixResponse } from "@/lib/collated-matrix-types";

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

describe("api/collated-matrix", () => {
  const created: string[] = [];

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    delete process.env.SSPSYGENE_DATA_DB;
    delete process.env.SSPSYGENE_OVERVIEW_DB;
    delete process.env.SSPSYGENE_OVERVIEW_ALL_DB;
    while (created.length) {
      const p = created.pop()!;
      try {
        fs.unlinkSync(p);
      } catch {
        /* ignore */
      }
    }
  });

  function createFixtureDbs(): { mainPath: string; ovPath: string } {
    const mainPath = path.join(
      os.tmpdir(),
      `sspsygene-collated-matrix-${process.pid}-${Math.random().toString(36).slice(2)}.db`,
    );
    const ovPath = mainPath.replace(/\.db$/, "-overview.db");
    created.push(mainPath, ovPath);

    const main = new Database(mainPath);
    main.exec(`
      CREATE TABLE modalities (
        key TEXT,
        label TEXT,
        assay_types TEXT,
        always_show INTEGER,
        sort_order INTEGER
      );
      INSERT INTO modalities VALUES
        ('expression', 'RNA expression', '["perturbation_deg"]', 1, 1),
        ('behavior', 'Behavior', '["behavior"]', 1, 2);

      CREATE TABLE data_tables (
        table_name TEXT,
        medium_label TEXT,
        source TEXT,
        gene_species TEXT,
        organism_key TEXT,
        model_system TEXT,
        anatomy_region TEXT,
        experiment_type TEXT
      );
      INSERT INTO data_tables VALUES
        ('ds_deg_a', 'Zheng 2024 - Perturb-seq DEG A', 'Zheng 2024', 'human', 'mouse', 'in_vivo', 'cerebral_cortex', 'crispr_ko'),
        ('ds_deg_b', 'Zheng 2024 - Perturb-seq Cell-Type Proportion Shifts in Mouse Cortex', 'Zheng 2024', 'human', 'mouse', 'in_vivo', 'cerebral_cortex', 'crispr_ko'),
        ('ds_cond', 'Doe 2025 - Condition Study', 'Doe 2025', 'human', 'human', 'organoid', 'forebrain', 'crispri'),
        ('ds_behav', 'Pruitt 2026 - Zebrafish Behavior', 'Pruitt 2026', 'human', 'zebrafish', 'in_vivo', 'whole_organism', 'crispr_ko');

      CREATE TABLE dataset_destinations (table_name TEXT, destination TEXT);
      INSERT INTO dataset_destinations VALUES
        ('ds_deg_a', 'dev'), ('ds_deg_a', 'int'), ('ds_deg_a', 'prod'),
        ('ds_deg_b', 'dev'), ('ds_deg_b', 'int'),
        ('ds_cond', 'dev'),
        ('ds_behav', 'dev'), ('ds_behav', 'int'), ('ds_behav', 'prod');
    `);
    main.close();

    const ov = new Database(ovPath);
    ov.exec(`
      CREATE TABLE overview_matrix_info (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO overview_matrix_info VALUES
        ('min_groups_floor', '2'),
        ('materialize_top_m', '200'),
        ('built_at', '2026-12-01T00:00:00Z');

      CREATE TABLE overview_matrix_genes (central_gene_id INTEGER, human_symbol TEXT);
      INSERT INTO overview_matrix_genes VALUES (2, 'SHANK3'), (1, 'CHD8');

      CREATE TABLE overview_matrix_expansions (modality_key TEXT, column_prefix TEXT);
      INSERT INTO overview_matrix_expansions VALUES
        ('expression', 'exp'),
        ('behavior', 'beh');

      CREATE TABLE overview_matrix_expanded_columns (
        modality_key TEXT,
        source_table TEXT,
        source_label TEXT,
        column_value TEXT,
        n_sig_groups INTEGER,
        metric TEXT,
        metric_domain TEXT,
        column_is_gene INTEGER,
        sort_rank INTEGER
      );
      INSERT INTO overview_matrix_expanded_columns VALUES
        ('expression', 'ds_deg_a', 'Zheng 2024 A', 'BDNF', 5, 'logfc', '[-2, 2]', 1, 1),
        ('expression', 'ds_deg_a', 'Zheng 2024 A', 'MECP2', 3, 'logfc', '[-2, 2]', 1, 2),
        ('expression', 'ds_cond', 'Doe 2025', 'SOX2', 4, 'logfc', '[-2, 2]', 1, 1),
        ('behavior', 'ds_behav', 'Pruitt 2026', 'Activity', 6, 'zscore', '[-3, 3]', 0, 1);

      CREATE TABLE overview_matrix_expanded_cells (
        modality_key TEXT,
        source_table TEXT,
        central_gene_id INTEGER,
        column_value TEXT,
        value REAL
      );
      INSERT INTO overview_matrix_expanded_cells VALUES
        ('expression', 'ds_deg_a', 1, 'BDNF', 1.25),
        ('expression', 'ds_cond', 1, 'SOX2', -0.9),
        ('behavior', 'ds_behav', 1, 'Activity', 2.1);

      CREATE TABLE overview_matrix_inferred_cells (
        modality_key TEXT,
        source_table TEXT,
        central_gene_id INTEGER,
        column_value TEXT,
        basis TEXT
      );
      INSERT INTO overview_matrix_inferred_cells VALUES
        -- Should NOT overwrite reported cell (1, BDNF)
        ('expression', 'ds_deg_a', 1, 'BDNF', 'screen'),
        -- Should populate inferred cell (2, BDNF) and (1, MECP2)
        ('expression', 'ds_deg_a', 2, 'BDNF', 'library'),
        ('expression', 'ds_deg_a', 1, 'MECP2', 'screen');

      CREATE TABLE overview_matrix_shared_cells (
        modality_key TEXT,
        source_table TEXT,
        central_gene_id INTEGER,
        column_value TEXT,
        shared_with_label TEXT
      );
      INSERT INTO overview_matrix_shared_cells VALUES
        ('behavior', 'ds_behav', 1, 'Activity', 'Other Behavior Study');

      CREATE TABLE overview_matrix_summary_columns (
        source_table TEXT,
        modality_key TEXT,
        column_prefix TEXT,
        source_label TEXT,
        base_metric TEXT,
        sig_rule TEXT,
        n_readouts_total INTEGER
      );
      INSERT INTO overview_matrix_summary_columns VALUES
        ('ds_deg_a', 'expression', 'exp', 'Zheng 2024 A', 'logfc', 'fdr < 0.05', 500),
        ('ds_deg_b', 'expression', 'exp', 'Zheng 2024 B', 'logfc', 'fdr < 0.05', 300),
        ('ds_cond', 'expression', 'exp', 'Doe 2025', 'logfc', 'fdr < 0.05', 200),
        ('ds_behav', 'behavior', 'beh', 'Pruitt 2026', 'zscore', 'p < 0.05', 20);

      CREATE TABLE overview_matrix_summary_cells (
        source_table TEXT,
        central_gene_id INTEGER,
        n_sig INTEGER,
        n_measured INTEGER,
        best_value REAL,
        n_inferred INTEGER,
        inferred_basis TEXT
      );
      INSERT INTO overview_matrix_summary_cells VALUES
        ('ds_deg_a', 1, 9, 100, 2.5, 4, 'screen'),
        ('ds_deg_b', 2, 99, 200, -1.8, 0, NULL),
        ('ds_cond', 1, 0, 50, 0.1, 10, 'library');

      CREATE TABLE overview_matrix_condition_columns (
        source_table TEXT,
        condition TEXT,
        label TEXT,
        n_readouts_total INTEGER,
        sort_rank INTEGER
      );
      INSERT INTO overview_matrix_condition_columns VALUES
        ('ds_cond', 'day30', 'Day 30', 100, 1),
        ('ds_cond', 'day60', 'Day 60', 100, 2);

      CREATE TABLE overview_matrix_condition_cells (
        source_table TEXT,
        central_gene_id INTEGER,
        condition TEXT,
        n_sig INTEGER,
        n_measured INTEGER
      );
      INSERT INTO overview_matrix_condition_cells VALUES
        ('ds_cond', 1, 'day30', 9, 100);

      CREATE TABLE overview_matrix_collated_groups (
        collate_group TEXT,
        label TEXT,
        studies TEXT
      );
      INSERT INTO overview_matrix_collated_groups VALUES
        ('deg', 'Differential expression', '[{"study":"zheng2024","label":"Zheng 2024"},{"study":"doe2025","label":"Doe 2025"}]'),
        ('phenotype', 'Phenotypes', '[{"study":"zheng2024","label":"Zheng 2024"}]');

      CREATE TABLE overview_matrix_collated_columns (
        collate_group TEXT,
        target_gene_id INTEGER,
        label TEXT,
        sum_k INTEGER,
        n_studies INTEGER,
        sort_rank INTEGER
      );
      INSERT INTO overview_matrix_collated_columns VALUES
        ('deg', 101, 'BDNF', 2, 2, 1),
        ('phenotype', 9001, 'Locomotion', 1, 1, 1);

      CREATE TABLE overview_matrix_collated_cells (
        collate_group TEXT,
        target_gene_id INTEGER,
        central_gene_id INTEGER,
        k INTEGER,
        n INTEGER,
        n_up INTEGER,
        n_down INTEGER,
        n_inferred INTEGER
      );
      INSERT INTO overview_matrix_collated_cells VALUES
        ('deg', 101, 1, 1, 2, 1, 0, 1),
        ('phenotype', 9001, 1, 1, 1, 0, 0, 0);

      CREATE TABLE overview_matrix_phenotype_tests (
        target_gene_id INTEGER,
        source_label TEXT,
        column_value TEXT
      );
      INSERT INTO overview_matrix_phenotype_tests VALUES
        (9001, 'Pruitt 2026', 'Total Distance'),
        (9001, 'Pruitt 2026', 'Burst Count');
    `);
    ov.close();

    return { mainPath, ovPath };
  }

  it("returns empty unmaterialized response when overview DB is absent", async () => {
    const mainPath = path.join(
      os.tmpdir(),
      `sspsygene-cm-noov-${process.pid}-${Math.random().toString(36).slice(2)}.db`,
    );
    created.push(mainPath);
    const main = new Database(mainPath);
    main.exec("CREATE TABLE data_tables (table_name TEXT);");
    main.close();

    process.env.SSPSYGENE_DATA_DB = mainPath;
    const { default: handler } = await import("@/pages/api/collated-matrix");
    const res = mockRes();
    await handler(mockReq({ colsPerDataset: "10", mode: "expanded" }), res);
    expect(res._status).toBe(200);
    const body = res._json as CollatedMatrixResponse;
    expect(body.sections).toEqual([]);
    expect(body.columns).toEqual([]);
    expect(body.genes).toEqual([]);
    expect(body.meta.materialized).toBe(false);
    expect(body.meta.colsPerDataset).toBe(10);
  });

  it("serves expanded mode with compact=1, compact=0, colsPerDataset truncation, inferred & shared cells", async () => {
    const { mainPath } = createFixtureDbs();
    process.env.SSPSYGENE_DATA_DB = mainPath;
    const { default: handler } = await import("@/pages/api/collated-matrix");

    // compact=1 (default) + colsPerDataset=1 truncates ds_deg_a's 2 columns down to 1
    const resCompact = mockRes();
    await handler(mockReq({ mode: "expanded", colsPerDataset: "1", compact: "1" }), resCompact);
    expect(resCompact._status).toBe(200);
    const compactBody = resCompact._json as CollatedMatrixResponse;
    expect(compactBody.meta.materialized).toBe(true);
    expect(compactBody.meta.expandedColumnsTruncated).toBe(true);
    expect(compactBody.meta.expandedColumnCount).toBe(4); // 1 (ds_deg_a) + 2 (ds_cond conditions) + 1 (ds_behav)
    expect(compactBody.meta.expandedColumnsAvailable).toBe(5); // 2 + 2 + 1
    expect(compactBody.sections.map((s) => ({ key: s.key, span: s.span }))).toEqual([
      { key: "expression", span: 3 },
      { key: "behavior", span: 1 },
    ]);

    // Check condition columns & restriction marker ("Dev only") on ds_cond
    const condCols = compactBody.columns.filter((c) => c.sourceTable === "ds_cond");
    expect(condCols.map((c) => c.label)).toEqual(["Day 30", "Day 60"]);
    expect(condCols[0]?.sourceLabel).toBe("Doe 2025 (Dev only)");

    // Genes sorted alphabetically: CHD8 then SHANK3
    expect(compactBody.genes.map((g) => g.humanSymbol)).toEqual(["CHD8", "SHANK3"]);
    const chd8 = compactBody.genes[0]!;
    const shank3 = compactBody.genes[1]!;

    // Reported cell wins over inferred cell for (CHD8, BDNF)
    expect(chd8.cells["exp:ds_deg_a:BDNF"]).toEqual({ value: 1.25 });
    // Inferred library cell for (SHANK3, BDNF)
    expect(shank3.cells["exp:ds_deg_a:BDNF"]).toEqual({ value: 0, inferred: "library" });
    // Shared phenotype cell
    expect(chd8.cells["beh:ds_behav:Activity"]).toEqual({
      value: 2.1,
      sharedWith: "Other Behavior Study",
    });
    // Condition cell log10(1 + 9) = 1
    expect(chd8.cells["exp:ds_cond:__condition__:1"]).toEqual({
      value: 1,
      nSig: 9,
      nMeasured: 100,
    });
    // datasetGroups populated
    expect(compactBody.datasetGroups?.ds_behav).toEqual({
      modelSystem: "in_vivo",
      region: "whole_organism",
      species: ["zebrafish"],
      experimentType: "crispr_ko",
    });

    // compact=0 + colsPerDataset=2 shows ds_deg_a's MECP2 inferred 'screen' cell and ds_cond's SOX2 expanded column
    const resFull = mockRes();
    await handler(mockReq({ mode: "expanded", colsPerDataset: "2", compact: "0" }), resFull);
    expect(resFull._status).toBe(200);
    const fullBody = resFull._json as CollatedMatrixResponse;
    expect(fullBody.meta.expandedColumnsTruncated).toBe(false);
    expect(fullBody.columns.map((c) => c.key)).toContain("exp:ds_cond:SOX2");
    expect(fullBody.genes[0]!.cells["exp:ds_deg_a:MECP2"]).toEqual({
      value: 0,
      inferred: "screen",
    });
  });

  it("serves summary mode with log10 values, collision disambiguation, and restriction markers", async () => {
    const { mainPath } = createFixtureDbs();
    process.env.SSPSYGENE_DATA_DB = mainPath;
    const { default: handler } = await import("@/pages/api/collated-matrix");

    const res = mockRes();
    await handler(mockReq({ mode: "summary" }), res);
    expect(res._status).toBe(200);
    const body = res._json as CollatedMatrixResponse;
    expect(body.meta.mode).toBe("summary");
    expect(body.columns).toHaveLength(4);

    // Colliding Zheng 2024 tables get descriptive detail appended (clipped on word boundary) + restriction markers
    const zhengA = body.columns.find((c) => c.sourceTable === "ds_deg_a");
    const zhengB = body.columns.find((c) => c.sourceTable === "ds_deg_b");
    expect(zhengA?.label).toBe("RNA expression · Zheng 2024 · Perturb-seq DEG A");
    expect(zhengB?.label).toContain("RNA expression · Zheng 2024 · ");
    expect(zhengB?.label).toContain("… (Internal only)");

    const doe = body.columns.find((c) => c.sourceTable === "ds_cond");
    expect(doe?.label).toBe("RNA expression · Doe 2025 (Dev only)");

    const chd8 = body.genes[0]!;
    const shank3 = body.genes[1]!;
    // log10(1 + 9) = 1
    expect(chd8.cells["exp:ds_deg_a:__summary__"]).toEqual({
      value: 1,
      nSig: 9,
      nMeasured: 100,
      best: 2.5,
      nInferred: 4,
      inferredBasis: "screen",
    });
    // log10(1 + 99) = 2
    expect(shank3.cells["exp:ds_deg_b:__summary__"]).toEqual({
      value: 2,
      nSig: 99,
      nMeasured: 200,
      best: -1.8,
    });
    expect(chd8.cells["exp:ds_cond:__summary__"]).toEqual({
      value: 0,
      nSig: 0,
      nMeasured: 50,
      best: 0.1,
      nInferred: 10,
      inferredBasis: "library",
    });
  });

  it("serves collated mode with k/n cells, phenotype contains, and multi-section studies", async () => {
    const { mainPath } = createFixtureDbs();
    process.env.SSPSYGENE_DATA_DB = mainPath;
    const { default: handler } = await import("@/pages/api/collated-matrix");

    const res = mockRes();
    await handler(mockReq({ mode: "collated", readouts: "50" }), res);
    expect(res._status).toBe(200);
    const body = res._json as CollatedMatrixResponse;
    expect(body.meta.mode).toBe("collated");
    expect(body.meta.collatedAvailable).toBe(true);
    expect(body.meta.collatedStudiesInSeveralSections).toEqual(["Zheng 2024"]);

    const degCol = body.columns.find((c) => c.key === "col:deg:101");
    expect(degCol?.columnIsGene).toBe(true);
    expect(degCol?.sourceLabel).toBe("2 studies");

    const phenoCol = body.columns.find((c) => c.key === "col:phenotype:9001");
    expect(phenoCol?.columnIsGene).toBe(false);
    expect(phenoCol?.contains).toEqual([
      { source: "Pruitt 2026", column: "Burst Count" },
      { source: "Pruitt 2026", column: "Total Distance" },
    ]);

    const chd8 = body.genes[0]!;
    expect(chd8.cells["col:deg:101"]).toEqual({
      value: 0.5,
      k: 1,
      n: 2,
      nUp: 1,
      nDown: 0,
      nInferred: 1,
    });
    expect(chd8.cells["col:phenotype:9001"]).toEqual({
      value: 1,
      k: 1,
      n: 1,
      nUp: 0,
      nDown: 0,
    });
  });

  it("rejects invalid query parameters with 400 and no Cache-Control header", async () => {
    const { mainPath } = createFixtureDbs();
    process.env.SSPSYGENE_DATA_DB = mainPath;
    const { default: handler } = await import("@/pages/api/collated-matrix");

    const res = mockRes();
    await handler(mockReq({ mode: "bogus" }), res);
    expect(res._status).toBe(400);
    expect(res._headers["cache-control"]).toBeUndefined();
  });
});

describe("lib/api-handler and collated-matrix/shared", () => {
  it("enforces methods, Zod validation, HttpError, 500 handling, and read cache headers", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { z } = await import("zod");
    const { HttpError, withApiHandler } = await import("@/lib/api-handler");

    const handler = withApiHandler(
      {
        methods: ["GET", "HEAD"],
        cache: "read",
        querySchema: z.object({ id: z.coerce.number().int().min(1) }),
        errorLabel: "test-handler",
      },
      ({ query }) => {
        if (query.id === 404) throw new HttpError(404, "Missing item");
        if (query.id === 500) throw new Error("boom");
        return { ok: true, id: query.id };
      },
    );

    const res405 = mockRes();
    await handler(mockReq({}, "POST"), res405);
    expect(res405._status).toBe(405);
    expect(res405._headers["allow"]).toBe("GET, HEAD");
    expect(res405._headers["cache-control"]).toBeUndefined();

    const res400 = mockRes();
    await handler(mockReq({ id: "0" }, "GET"), res400);
    expect(res400._status).toBe(400);
    expect(res400._headers["cache-control"]).toBeUndefined();

    const res404 = mockRes();
    await handler(mockReq({ id: "404" }, "GET"), res404);
    expect(res404._status).toBe(404);
    expect(res404._json).toEqual({ error: "Missing item" });
    expect(res404._headers["cache-control"]).toBeUndefined();

    const res500 = mockRes();
    await handler(mockReq({ id: "500" }, "GET"), res500);
    expect(res500._status).toBe(500);
    expect(res500._json).toEqual({ error: "Internal server error" });
    expect(res500._headers["cache-control"]).toBeUndefined();

    const res200 = mockRes();
    await handler(mockReq({ id: "7" }, "GET"), res200);
    expect(res200._status).toBe(200);
    expect(res200._json).toEqual({ ok: true, id: 7 });
    expect(res200._headers["cache-control"]).toMatch(/public.*max-age=60/);

    const disabledHandler = withApiHandler(
      { methods: ["GET"], enabled: false },
      () => ({ ok: true }),
    );
    const resDisabled = mockRes();
    await disabledHandler(mockReq({}, "GET"), resDisabled);
    expect(resDisabled._status).toBe(404);

    const { authorYearLabel, truncateOnWord, parseDomain } = await import(
      "@/lib/collated-matrix/shared"
    );
    expect(authorYearLabel("Zheng 2024 - Perturb-seq", "fallback")).toBe("Zheng 2024");
    expect(authorYearLabel(null, "fallback")).toBe("fallback");
    expect(truncateOnWord("short text", 20)).toBe("short text");
    expect(truncateOnWord("alpha beta gamma delta", 12)).toBe("alpha beta…");
    expect(parseDomain("[-2, 2]")).toEqual([-2, 2]);
    expect(parseDomain("bad")).toBeNull();
  });
});
