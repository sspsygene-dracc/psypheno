// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { NextApiRequest, NextApiResponse } from "next";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PublicationEntry } from "@/pages/api/publications";

interface MockRes extends NextApiResponse {
  _status: number;
  _json: unknown;
  _headers: Record<string, string>;
}

function mockReq(method = "GET"): NextApiRequest {
  return {
    method,
    query: {},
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

describe("api/publications", () => {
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

  it("groups tables by DOI, merges tags/assays/links, computes restricted, and sorts newest first with null year last", async () => {
    const dbPath = path.join(
      os.tmpdir(),
      `sspsygene-publications-${process.pid}-${Math.random().toString(36).slice(2)}.db`,
    );
    created.push(dbPath);
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE data_tables (
        table_name TEXT,
        short_label TEXT,
        medium_label TEXT,
        long_label TEXT,
        description TEXT,
        gene_columns TEXT,
        gene_species TEXT,
        display_columns TEXT,
        scalar_columns TEXT,
        link_tables TEXT,
        links TEXT,
        categories TEXT,
        source TEXT,
        assay TEXT,
        organism TEXT,
        publication_title TEXT,
        publication_doi TEXT,
        publication_pmid TEXT,
        publication_year INTEGER,
        publication_journal TEXT,
        publication_first_author TEXT,
        publication_last_author TEXT,
        publication_author_count INTEGER,
        publication_authors TEXT,
        publication_sspsygene_grants TEXT,
        model_system TEXT,
        anatomy TEXT,
        anatomy_closure TEXT,
        anatomy_column TEXT,
        stage TEXT,
        stage_detail TEXT,
        experiment_type TEXT
      );

      CREATE TABLE dataset_destinations (
        table_name TEXT,
        destination TEXT
      );

      CREATE TABLE link_only_publications (
        dataset TEXT,
        deploy_to TEXT,
        description TEXT,
        links TEXT,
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
        stage TEXT,
        stage_detail TEXT,
        experiment_type TEXT
      );

      -- DOI A (2025, Author: Zheng): two tables -> merged assays, modelSystems, anatomy, organisms; one prod + one dev -> restricted=false
      INSERT INTO data_tables VALUES (
        'zheng_t1', 'Zheng T1', 'Zheng 2025 T1', NULL, 'desc 1',
        'gene', 'human', 'gene,p', 'p', NULL,
        '[{"label":"GEO","url":"https://example.org/t1"}]',
        NULL, 'Zheng 2025', 'perturbation_deg, bulk_rna', 'Human',
        'Paper A Title', '10.1000/a', '111', 2025, 'Nature',
        'Zheng, A.', 'Chen, Z.', 4, '["Zheng, A.","Chen, Z."]', '["U01MH1"]',
        'organoid', '[{"id":"UBERON:0000956","label":"Cerebral cortex"}]', '["UBERON:0000956","UBERON:0000955"]',
        NULL, 'fetal', NULL, 'crispr_ko'
      );
      INSERT INTO data_tables VALUES (
        'zheng_t2', 'Zheng T2', 'Zheng 2025 T2', NULL, 'desc 2',
        'gene', 'mouse', 'gene,p', 'p', NULL,
        '[{"label":"GEO","url":"https://example.org/t2"}]',
        NULL, 'Zheng 2025', 'bulk_rna, ppi', 'Mouse',
        'Paper A Title', '10.1000/a', '111', 2025, 'Nature',
        'Zheng, A.', 'Chen, Z.', 4, '["Zheng, A.","Chen, Z."]', '["U01MH1"]',
        'in_vivo', '[{"id":"UBERON:0000956","label":"Cerebral cortex"},{"id":"UBERON:0002421","label":"Hippocampus"}]',
        '["UBERON:0000956","UBERON:0002421"]',
        NULL, 'adult', NULL, 'crispr_ko'
      );

      -- DOI B (2026, Author: Adams): dev/int only -> restricted=true
      INSERT INTO data_tables VALUES (
        'adams_t1', 'Adams T1', 'Adams 2026 T1', NULL, 'desc b',
        'gene', 'human', 'gene,p', 'p', NULL,
        NULL, NULL, 'Adams 2026', 'scrna', 'Human',
        'Paper B Title', '10.1000/b', '222', 2026, 'Science',
        'Adams, B.', 'Adams, B.', 1, '["Adams, B."]', NULL,
        'ineurons', NULL, NULL, NULL, NULL, NULL, 'crispri'
      );

      -- DOI C (2025, Author: Baker): ties year 2025 with Zheng, sorts before Zheng by firstAuthor
      INSERT INTO data_tables VALUES (
        'baker_t1', 'Baker T1', 'Baker 2025 T1', NULL, 'desc c',
        'gene', 'human', 'gene,p', 'p', NULL,
        NULL, NULL, 'Baker 2025', 'scrna', 'Human',
        'Paper C Title', '10.1000/c', '333', 2025, 'Cell',
        'Baker, C.', 'Baker, C.', 1, '["Baker, C."]', NULL,
        'postmortem', NULL, NULL, NULL, NULL, NULL, 'observational'
      );

      -- Table with NULL publication_doi should be excluded
      INSERT INTO data_tables (table_name, gene_columns, gene_species, display_columns, scalar_columns, publication_doi)
      VALUES ('no_doi', 'gene', 'human', 'gene', '', NULL);

      INSERT INTO dataset_destinations VALUES
        ('zheng_t1', 'dev'), ('zheng_t1', 'int'),
        ('zheng_t2', 'dev'), ('zheng_t2', 'int'), ('zheng_t2', 'prod'),
        ('adams_t1', 'dev'), ('adams_t1', 'int'),
        ('baker_t1', 'dev'), ('baker_t1', 'int'), ('baker_t1', 'prod');

      -- Link-only rows:
      -- 1) Merges into DOI A by DOI (adds link without duplicate entry, deduplicates identical URL)
      INSERT INTO link_only_publications VALUES (
        'zheng_portal', 'dev,int', 'Portal blurb',
        '[{"label":"Cell Browser","url":"https://example.org/cb"},{"label":"GEO","url":"https://example.org/cb"}]',
        'Paper A Title', 'Zheng, A.', 'Chen, Z.', 4, '["Zheng, A."]', 2025, 'Nature',
        '10.1000/a', '111', NULL,
        'cell_line', '[{"id":"UBERON:0001891","label":"Midbrain"}]', '["UBERON:0001891"]',
        NULL, NULL, NULL
      );
      -- 2) Standalone link-only paper with NULL year (sorts last) and dev-only deploy_to -> restricted=true
      INSERT INTO link_only_publications VALUES (
        'standalone_lo', 'dev', 'Standalone link-only paper',
        '[{"label":"Portal","url":"https://example.org/portal"}]',
        'Preprint Title', 'Zeta, Z.', 'Zeta, Z.', 1, '["Zeta, Z."]', NULL, 'bioRxiv',
        '10.1000/lo', NULL, '["U01MH2"]',
        'curated', NULL, NULL, NULL, NULL, 'curated'
      );
    `);
    db.close();

    process.env.SSPSYGENE_DATA_DB = dbPath;
    const { default: handler } = await import("@/pages/api/publications");

    const res = mockRes();
    await handler(mockReq(), res);
    expect(res._status).toBe(200);
    const body = res._json as { publications: PublicationEntry[] };

    // Order: 2026 (Adams), 2025 Baker, 2025 Zheng, NULL Zeta
    expect(body.publications.map((p) => p.doi)).toEqual([
      "10.1000/b",
      "10.1000/c",
      "10.1000/a",
      "10.1000/lo",
    ]);

    const adams = body.publications[0]!;
    expect(adams.restricted).toBe(true);

    const baker = body.publications[1]!;
    expect(baker.restricted).toBe(false);

    const zheng = body.publications[2]!;
    expect(zheng.tables.map((t) => t.tableName)).toEqual(["zheng_t1", "zheng_t2"]);
    expect(zheng.assays).toEqual(["perturbation_deg", "bulk_rna", "ppi"]);
    expect(zheng.organisms).toEqual(["Human", "Mouse"]);
    expect(zheng.modelSystems).toEqual(["organoid", "in_vivo", "cell_line"]);
    expect(zheng.anatomy.map((a) => a.id)).toEqual([
      "UBERON:0000956",
      "UBERON:0002421",
      "UBERON:0001891",
    ]);
    expect(zheng.restricted).toBe(false);
    expect(zheng.links).toEqual([
      { label: "Cell Browser", url: "https://example.org/cb" },
    ]);
    expect(zheng.description).toBe("Portal blurb");

    const standalone = body.publications[3]!;
    expect(standalone.tables).toEqual([]);
    expect(standalone.linkOnlyDestinations).toEqual(["dev"]);
    expect(standalone.restricted).toBe(true);
    expect(standalone.links).toEqual([
      { label: "Portal", url: "https://example.org/portal" },
    ]);
    expect(standalone.sspsygeneGrants).toEqual(["U01MH2"]);
  });
});

describe("lib/table-metadata and api/full-datasets study_kind", () => {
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

  it("parses CSV, JSON arrays/records, table labels, and label maps safely", async () => {
    const {
      splitCsv,
      parseJsonStringArray,
      parseJsonRecord,
      parseTableLabels,
      readLabelMap,
    } = await import("@/lib/table-metadata");

    expect(splitCsv(null)).toEqual([]);
    expect(splitCsv(" a, , b ,c ")).toEqual(["a", "b", "c"]);
    expect(parseJsonStringArray(null)).toEqual([]);
    expect(parseJsonStringArray("{broken")).toEqual([]);
    expect(parseJsonStringArray('["a", 1, "b"]')).toEqual(["a", "b"]);
    expect(parseJsonRecord(null)).toBeNull();
    expect(parseJsonRecord("[]")).toBeNull();
    expect(parseJsonRecord("{bad")).toBeNull();
    expect(parseJsonRecord('{"k":"v","n":1}')).toEqual({ k: "v" });
    expect(
      parseTableLabels({ field_labels: '{"a":"A"}', column_labels: "{bad" }),
    ).toEqual({ fieldLabels: { a: "A" }, columnLabels: null });

    const dbPath = path.join(
      os.tmpdir(),
      `sspsygene-tblmeta-${process.pid}-${Math.random().toString(36).slice(2)}.db`,
    );
    created.push(dbPath);
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE assay_types (key TEXT, label TEXT);
      INSERT INTO assay_types VALUES ('z', 'Zebra'), ('a', 'Alpha');
    `);
    expect(readLabelMap(db, "assay_types", { orderByKey: true })).toEqual({
      a: "Alpha",
      z: "Zebra",
    });
    expect(readLabelMap(db, "missing_table")).toEqual({});
    db.close();
  });

  it("returns study_kind from data_tables when present and null on pre-rebuild DBs", async () => {
    const dbWithCol = path.join(
      os.tmpdir(),
      `sspsygene-fd-with-${process.pid}-${Math.random().toString(36).slice(2)}.db`,
    );
    created.push(dbWithCol);
    const db1 = new Database(dbWithCol);
    db1.exec(`
      CREATE TABLE data_tables (
        table_name TEXT, short_label TEXT, medium_label TEXT, long_label TEXT,
        description TEXT, gene_columns TEXT, gene_species TEXT, display_columns TEXT,
        scalar_columns TEXT, link_tables TEXT, links TEXT, categories TEXT,
        source TEXT, assay TEXT, organism TEXT, organism_key TEXT,
        publication_first_author TEXT, publication_last_author TEXT,
        publication_author_count INTEGER, publication_authors TEXT,
        publication_year INTEGER, publication_journal TEXT, publication_doi TEXT,
        publication_sspsygene_grants TEXT, preprocessing TEXT, study_kind TEXT
      );
      INSERT INTO data_tables (
        table_name, gene_columns, gene_species, display_columns, scalar_columns, study_kind
      ) VALUES
        ('wamsley_2024_cluster_markers', 'gene', 'human', 'gene,p', 'p', 'cell_type_reference'),
        ('other_ds', 'gene', 'human', 'gene,p', 'p', NULL);
    `);
    db1.close();

    process.env.SSPSYGENE_DATA_DB = dbWithCol;
    const { default: handler1 } = await import("@/pages/api/full-datasets");
    const res1 = mockRes();
    await handler1(mockReq(), res1);
    expect(res1._status).toBe(200);
    const ds1 = (res1._json as { datasets: Array<{ table_name: string; study_kind: string | null }> }).datasets;
    expect(ds1.find((d) => d.table_name === "wamsley_2024_cluster_markers")?.study_kind).toBe("cell_type_reference");
    expect(ds1.find((d) => d.table_name === "other_ds")?.study_kind).toBeNull();

    vi.resetModules();
    const dbWithoutCol = path.join(
      os.tmpdir(),
      `sspsygene-fd-without-${process.pid}-${Math.random().toString(36).slice(2)}.db`,
    );
    created.push(dbWithoutCol);
    const db2 = new Database(dbWithoutCol);
    db2.exec(`
      CREATE TABLE data_tables (
        table_name TEXT, short_label TEXT, medium_label TEXT, long_label TEXT,
        description TEXT, gene_columns TEXT, gene_species TEXT, display_columns TEXT,
        scalar_columns TEXT, link_tables TEXT, links TEXT, categories TEXT,
        source TEXT, assay TEXT, organism TEXT,
        publication_first_author TEXT, publication_last_author TEXT,
        publication_author_count INTEGER, publication_authors TEXT,
        publication_year INTEGER, publication_journal TEXT, publication_doi TEXT,
        publication_sspsygene_grants TEXT, preprocessing TEXT
      );
      INSERT INTO data_tables (
        table_name, gene_columns, gene_species, display_columns, scalar_columns
      ) VALUES ('legacy_ds', 'gene', 'human', 'gene,p', 'p');
    `);
    db2.close();

    process.env.SSPSYGENE_DATA_DB = dbWithoutCol;
    const { default: handler2 } = await import("@/pages/api/full-datasets");
    const res2 = mockRes();
    await handler2(mockReq(), res2);
    expect(res2._status).toBe(200);
    const ds2 = (res2._json as { datasets: Array<{ table_name: string; study_kind: string | null }> }).datasets;
    expect(ds2[0]?.study_kind).toBeNull();
  });
});
