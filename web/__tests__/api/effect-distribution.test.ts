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
  method: string,
  query: Record<string, string | string[]> = {},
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

function createFixtureDb(): string {
  const p = path.join(
    os.tmpdir(),
    `sspsygene-effdist-${process.pid}-${Math.random().toString(36).slice(2)}.db`,
  );
  const db = new Database(p);
  db.exec(`
    CREATE TABLE central_gene (
      id INTEGER PRIMARY KEY,
      human_symbol TEXT,
      mouse_symbols TEXT,
      kind TEXT DEFAULT 'gene'
    );
    INSERT INTO central_gene VALUES
      (0, 'A1BG', 'A1bg', 'gene'),
      (1, 'TP53', 'Trp53', 'gene'),
      (2, 'BRCA1', 'Brca1', 'gene');

    CREATE TABLE data_tables (
      table_name TEXT,
      effect_column TEXT,
      pvalue_column TEXT,
      fdr_column TEXT,
      display_columns TEXT,
      link_tables TEXT,
      field_labels TEXT
    );
    INSERT INTO data_tables VALUES
      ('per_gene', 'eff', 'p', NULL, 'eff,p', 'g:per_gene__g:perturbed', NULL),
      ('expt', 'eff', 'p', NULL, 'eff,p', 'p:expt__p:perturbed,t:expt__t:target', NULL);

    CREATE TABLE per_gene (id INTEGER PRIMARY KEY, eff REAL, p REAL);
    CREATE TABLE per_gene__g (central_gene_id INTEGER, id INTEGER, PRIMARY KEY (central_gene_id, id));
    INSERT INTO per_gene VALUES (1, 0.5, 0.01), (2, -0.3, 0.2), (3, 0.9, 0.001);
    INSERT INTO per_gene__g VALUES (0, 1), (1, 2), (2, 3);

    CREATE TABLE expt (id INTEGER PRIMARY KEY, eff REAL, p REAL);
    CREATE TABLE expt__p (central_gene_id INTEGER, id INTEGER, PRIMARY KEY (central_gene_id, id));
    CREATE TABLE expt__t (central_gene_id INTEGER, id INTEGER, PRIMARY KEY (central_gene_id, id));
    INSERT INTO expt VALUES (1, 0.2, 0.01), (2, 0.4, 0.02), (3, -0.5, 0.03), (4, 0.8, 0.04);
    INSERT INTO expt__p VALUES (0, 1), (0, 2), (1, 3), (1, 4);
    INSERT INTO expt__t VALUES (0, 1), (2, 2), (0, 3), (2, 4);
  `);
  db.close();
  return p;
}

describe("api/effect-distribution", () => {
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

  it("rejects non-GET with 405 and Allow: GET", async () => {
    const { default: handler } = await import("@/pages/api/effect-distribution");
    const res = mockRes();
    await handler(mockReq("POST", {}), res);
    expect(res._status).toBe(405);
    expect(res._headers["allow"]).toBe("GET");
  });

  it("rejects invalid or oversized tableName with 400", async () => {
    const { default: handler } = await import("@/pages/api/effect-distribution");
    for (const bad of ["", "bad-table", "x;DROP", "a".repeat(129)]) {
      const res = mockRes();
      await handler(mockReq("GET", { tableName: bad }), res);
      expect(res._status).toBe(400);
    }
  });

  it("does not cache 404 for missing table", async () => {
    const dbPath = createFixtureDb();
    created.push(dbPath);
    process.env.SSPSYGENE_DATA_DB = dbPath;
    const { default: handler } = await import("@/pages/api/effect-distribution");

    const r404 = mockRes();
    await handler(mockReq("GET", { tableName: "future_tbl" }), r404);
    expect(r404._status).toBe(404);
    expect(r404._headers["cache-control"]).toBeUndefined();

    // Add table to DB and verify subsequent request succeeds (wasn't cached as 404).
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE future_tbl (id INTEGER PRIMARY KEY, eff REAL, p REAL);
      INSERT INTO future_tbl VALUES (1, 0.7, 0.005);
      INSERT INTO data_tables VALUES ('future_tbl', 'eff', 'p', NULL, 'eff,p', NULL, NULL);
    `);
    db.close();

    const r200 = mockRes();
    await handler(mockReq("GET", { tableName: "future_tbl" }), r200);
    expect(r200._status).toBe(200);
    expect((r200._json as { nNonNull: number }).nNonNull).toBe(1);
  });

  it("handles central_gene.id = 0 (A1BG) in both per-gene and experiment tables", async () => {
    const dbPath = createFixtureDb();
    created.push(dbPath);
    process.env.SSPSYGENE_DATA_DB = dbPath;
    const { default: handler } = await import("@/pages/api/effect-distribution");

    const rPerGene = mockRes();
    await handler(
      mockReq("GET", { tableName: "per_gene", perturbedCentralGeneId: "0" }),
      rPerGene,
    );
    expect(rPerGene._status).toBe(200);
    const pgBody = rPerGene._json as {
      perGeneTable: boolean;
      nNonNull: number;
      geneRows: Array<{ rowKey: string }>;
    };
    expect(pgBody.perGeneTable).toBe(true);
    expect(pgBody.nNonNull).toBe(3);
    expect(pgBody.geneRows.map((r) => r.rowKey)).toEqual(["1"]);

    const rExpt = mockRes();
    await handler(
      mockReq("GET", {
        tableName: "expt",
        perturbedCentralGeneId: "0",
        targetCentralGeneId: "0",
      }),
      rExpt,
    );
    expect(rExpt._status).toBe(200);
    const exBody = rExpt._json as {
      perGeneTable: boolean;
      nNonNull: number;
      geneRows: Array<{ rowKey: string }>;
    };
    expect(exBody.perGeneTable).toBe(false);
    expect(exBody.nNonNull).toBe(2);
    expect(exBody.geneRows.map((r) => r.rowKey)).toEqual(["1"]);

    // Rejects invalid integer strings with 400
    for (const badId of ["1.5", "abc", "-2", " 0"]) {
      const rBad = mockRes();
      await handler(
        mockReq("GET", { tableName: "per_gene", perturbedCentralGeneId: badId }),
        rBad,
      );
      expect(rBad._status).toBe(400);
    }
  });
});
