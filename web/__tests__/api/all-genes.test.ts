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
    `sspsygene-all-genes-${process.pid}-${Math.random().toString(36).slice(2)}.db`,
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
      kind TEXT NOT NULL DEFAULT 'gene'
    );
    CREATE TABLE extra_gene_synonyms (
      central_gene_id INTEGER,
      synonym TEXT
    );
    CREATE TABLE extra_mouse_symbols (
      central_gene_id INTEGER,
      symbol TEXT
    );

    INSERT INTO central_gene (id, human_symbol, mouse_symbols, human_synonyms, mouse_synonyms, num_datasets, kind) VALUES
      (1, 'A1BG', 'A1bg', NULL, NULL, 2, 'gene'),
      (2, 'bA255A11.4', NULL, NULL, NULL, 2, 'gene'),
      (3, 'bP-21201H5.1', NULL, NULL, NULL, 2, 'gene'),
      (4, 'BRCA1', 'Brca1', NULL, NULL, 5, 'gene'),
      (5, 'ZZZ3', 'Zzz3', NULL, NULL, 3, 'gene'),
      (6, 'c1orf100', NULL, NULL, NULL, 2, 'gene'),
      (7, NULL, 'Gm12345', NULL, NULL, 1, 'gene'),
      (8, 'NonTarget1', NULL, NULL, NULL, 4, 'control'),
      (9, 'ZERO_DS', NULL, NULL, NULL, 0, 'gene');
  `);
  db.close();
  return p;
}

type AllGenesBody = {
  genes: Array<{
    centralGeneId: number;
    humanSymbol: string | null;
    displayLabel: string | null;
    datasetCount: number;
  }>;
  total: number;
};

describe("api/all-genes", () => {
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

  it("sorts mixed-case human_symbol case-insensitively in DESC order (ZZZ3 first, NULL last)", async () => {
    const dbPath = createFixtureDb();
    created.push(dbPath);
    process.env.SSPSYGENE_DATA_DB = dbPath;

    const { default: handler } = await import("@/pages/api/all-genes");
    const res = mockRes();
    await handler(
      mockReq("GET", { sortBy: "human_symbol", sortDir: "desc" }),
      res,
    );

    expect(res._status).toBe(200);
    const body = res._json as AllGenesBody;
    expect(body.total).toBe(7);
    expect(body.genes.map((g) => g.humanSymbol)).toEqual([
      "ZZZ3",
      "c1orf100",
      "BRCA1",
      "bP-21201H5.1",
      "bA255A11.4",
      "A1BG",
      null,
    ]);
  });

  it("sorts mixed-case human_symbol case-insensitively in ASC order (NULL last)", async () => {
    const dbPath = createFixtureDb();
    created.push(dbPath);
    process.env.SSPSYGENE_DATA_DB = dbPath;

    const { default: handler } = await import("@/pages/api/all-genes");
    const res = mockRes();
    await handler(
      mockReq("GET", { sortBy: "human_symbol", sortDir: "asc" }),
      res,
    );

    expect(res._status).toBe(200);
    const body = res._json as AllGenesBody;
    expect(body.genes.map((g) => g.humanSymbol)).toEqual([
      "A1BG",
      "bA255A11.4",
      "bP-21201H5.1",
      "BRCA1",
      "c1orf100",
      "ZZZ3",
      null,
    ]);
  });

  it("uses case-insensitive human_symbol tiebreaker when sorting by num_datasets", async () => {
    const dbPath = createFixtureDb();
    created.push(dbPath);
    process.env.SSPSYGENE_DATA_DB = dbPath;

    const { default: handler } = await import("@/pages/api/all-genes");
    const res = mockRes();
    await handler(
      mockReq("GET", { sortBy: "num_datasets", sortDir: "desc" }),
      res,
    );

    expect(res._status).toBe(200);
    const body = res._json as AllGenesBody;
    // BRCA1 (5), ZZZ3 (3), then the four num_datasets=2 genes sorted case-insensitively,
    // then mouse-only NULL human_symbol (1).
    expect(body.genes.map((g) => g.humanSymbol)).toEqual([
      "BRCA1",
      "ZZZ3",
      "A1BG",
      "bA255A11.4",
      "bP-21201H5.1",
      "c1orf100",
      null,
    ]);
  });
});
