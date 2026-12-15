import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function makeTmpDb(value: string): string {
  const p = path.join(
    os.tmpdir(),
    `sspsygene-test-${process.pid}-${Math.random().toString(36).slice(2)}.db`,
  );
  const db = new Database(p);
  db.exec("CREATE TABLE t (v TEXT)");
  db.prepare("INSERT INTO t (v) VALUES (?)").run(value);
  db.close();
  return p;
}

function readSentinel(dbPath: string): string {
  const db = new Database(dbPath, { readonly: true });
  const row = db.prepare("SELECT v FROM t LIMIT 1").get() as { v: string };
  db.close();
  return row.v;
}

describe("getDb", () => {
  const created: string[] = [];
  let target: string;

  beforeEach(() => {
    vi.resetModules();
    target = path.join(
      os.tmpdir(),
      `sspsygene-test-target-${process.pid}-${Math.random().toString(36).slice(2)}.db`,
    );
    created.push(target);
  });

  afterEach(() => {
    delete process.env.SSPSYGENE_DATA_DB;
    delete process.env.SSPSYGENE_META_DB;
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

  it("throws when SSPSYGENE_DATA_DB is unset", async () => {
    delete process.env.SSPSYGENE_DATA_DB;
    const { getDb } = await import("@/lib/db");
    expect(() => getDb()).toThrow(/SSPSYGENE_DATA_DB/);
  });

  it("opens the database read-only and returns a usable handle", async () => {
    const src = makeTmpDb("A");
    created.push(src);
    fs.copyFileSync(src, target);
    process.env.SSPSYGENE_DATA_DB = target;

    const { getDb } = await import("@/lib/db");
    const db = getDb();
    const row = db.prepare("SELECT v FROM t LIMIT 1").get() as { v: string };
    expect(row.v).toBe("A");
    expect(db.readonly).toBe(true);
  });

  it("returns the same instance when nothing changed", async () => {
    const src = makeTmpDb("A");
    created.push(src);
    fs.copyFileSync(src, target);
    process.env.SSPSYGENE_DATA_DB = target;

    const { getDb } = await import("@/lib/db");
    const a = getDb();
    const b = getDb();
    expect(a).toBe(b);
  });

  it("re-opens after an atomic rename swaps the inode", async () => {
    const srcA = makeTmpDb("A");
    const srcB = makeTmpDb("B");
    created.push(srcA, srcB);
    fs.copyFileSync(srcA, target);
    process.env.SSPSYGENE_DATA_DB = target;

    const { getDb } = await import("@/lib/db");
    const a = getDb();
    expect(
      (a.prepare("SELECT v FROM t LIMIT 1").get() as { v: string }).v,
    ).toBe("A");

    // Atomic rename — what `sspsygene load-db` does. Different inode.
    const inoBefore = fs.statSync(target).ino;
    fs.renameSync(srcB, target);
    created.splice(created.indexOf(srcB), 1);
    const inoAfter = fs.statSync(target).ino;
    expect(inoAfter).not.toBe(inoBefore);

    const b = getDb();
    expect(b).not.toBe(a);
    expect(
      (b.prepare("SELECT v FROM t LIMIT 1").get() as { v: string }).v,
    ).toBe("B");
  });

  it("prefers dev's all-destinations overview DB when it exists (#241)", async () => {
    const src = makeTmpDb("A");
    created.push(src);
    fs.copyFileSync(src, target);
    process.env.SSPSYGENE_DATA_DB = target;

    const stem = target.replace(/\.db$/, "");
    const writeOverview = (p: string, scope: string) => {
      const d = new Database(p);
      d.exec("CREATE TABLE overview_matrix_info (key TEXT, value TEXT)");
      d.prepare("INSERT INTO overview_matrix_info VALUES (?, ?)").run(
        "destination_scope",
        scope,
      );
      d.close();
      created.push(p);
    };
    writeOverview(`${stem}-overview.db`, "prod");
    writeOverview(`${stem}-overview-all.db`, "all");

    const { getDb } = await import("@/lib/db");
    const scope = () =>
      (
        getDb()
          .prepare(
            "SELECT value FROM overview.overview_matrix_info " +
              "WHERE key = 'destination_scope'",
          )
          .get() as { value: string }
      ).value;
    expect(scope()).toBe("all");

    // Without the preview file (int / prod) the prod-only file is served.
    fs.unlinkSync(`${stem}-overview-all.db`);
    expect(scope()).toBe("prod");
  });

  it("smoke: confirm sentinel readback helper works", () => {
    const p = makeTmpDb("hello");
    created.push(p);
    expect(readSentinel(p)).toBe("hello");
  });

  it("recovers from a corrupt/failed derived ATTACH once replaced with a valid DB", async () => {
    const src = makeTmpDb("A");
    created.push(src);
    fs.copyFileSync(src, target);
    process.env.SSPSYGENE_DATA_DB = target;

    const stem = target.replace(/\.db$/, "");
    const metaPath = `${stem}-meta.db`;
    const ovPath = `${stem}-overview.db`;
    created.push(metaPath, ovPath);

    // Corrupt derived files must not crash getDb() and must report attached: false.
    fs.writeFileSync(metaPath, "not a sqlite database");
    fs.writeFileSync(ovPath, "corrupt overview bytes");

    const { getDbState, tableExists } = await import("@/lib/db");
    const state1 = getDbState();
    const db1 = state1.db;
    expect((db1.prepare("SELECT v FROM t").get() as { v: string }).v).toBe("A");
    expect(state1.meta.attached).toBe(false);
    expect(state1.overview.attached).toBe(false);
    expect(tableExists(db1, "gene_combined_pvalues_target", "meta")).toBe(false);
    expect(tableExists(db1, "overview_matrix_genes", "overview")).toBe(false);

    // Replace corrupt files via atomic rename with valid DBs — cachedKey must not stay pinned.
    const validMetaTmp = `${metaPath}.tmp`;
    const m = new Database(validMetaTmp);
    m.exec(
      "CREATE TABLE meta_analysis_info (key TEXT, value TEXT);" +
        "INSERT INTO meta_analysis_info VALUES ('built_at', '2026-12-01T00:00:00Z');" +
        "CREATE TABLE gene_combined_pvalues_target (central_gene_id INTEGER);",
    );
    m.close();
    fs.renameSync(validMetaTmp, metaPath);

    const validOvTmp = `${ovPath}.tmp`;
    const o = new Database(validOvTmp);
    o.exec(
      "CREATE TABLE overview_matrix_info (key TEXT, value TEXT);" +
        "INSERT INTO overview_matrix_info VALUES ('built_at', '2026-12-01T00:00:00Z');" +
        "CREATE TABLE overview_matrix_genes (central_gene_id INTEGER);",
    );
    o.close();
    fs.renameSync(validOvTmp, ovPath);

    const state2 = getDbState();
    const db2 = state2.db;
    expect(db2).not.toBe(db1);
    expect(state2.meta.attached).toBe(true);
    expect(state2.meta.builtAt).toBe("2026-12-01T00:00:00Z");
    expect(state2.overview.attached).toBe(true);
    expect(tableExists(db2, "gene_combined_pvalues_target", "meta")).toBe(true);
    expect(tableExists(db2, "overview_matrix_genes", "overview")).toBe(true);
  });

  it("leaves the previous open connection intact and serving if reconnect fails", async () => {
    const srcA = makeTmpDb("A");
    const srcB = makeTmpDb("B");
    const corruptPath = path.join(
      os.tmpdir(),
      `sspsygene-test-corrupt-${process.pid}-${Math.random().toString(36).slice(2)}.db`,
    );
    fs.writeFileSync(corruptPath, "not a sqlite database");
    created.push(srcA, srcB, corruptPath);

    fs.copyFileSync(srcA, target);
    process.env.SSPSYGENE_DATA_DB = target;

    const { getDbState } = await import("@/lib/db");
    const state1 = getDbState();
    expect(Object.isFrozen(state1)).toBe(true);
    expect(Object.isFrozen(state1.meta)).toBe(true);
    expect(Object.isFrozen(state1.overview)).toBe(true);
    expect(state1.db.open).toBe(true);
    expect(
      (state1.db.prepare("SELECT v FROM t LIMIT 1").get() as { v: string }).v,
    ).toBe("A");

    // 1. Pointing SSPSYGENE_DATA_DB to a corrupt file triggers a reopen that throws.
    //    The previous handle must stay open, and restoring the path returns it intact.
    process.env.SSPSYGENE_DATA_DB = corruptPath;
    expect(() => getDbState()).toThrow();
    expect(state1.db.open).toBe(true);
    expect(
      (state1.db.prepare("SELECT v FROM t LIMIT 1").get() as { v: string }).v,
    ).toBe("A");

    process.env.SSPSYGENE_DATA_DB = target;
    const restored = getDbState();
    expect(restored).toBe(state1);
    expect(restored.db.open).toBe(true);
    expect(
      (restored.db.prepare("SELECT v FROM t LIMIT 1").get() as { v: string }).v,
    ).toBe("A");

    // 2. Replacing target in-place with a corrupt file also throws without closing state1.
    const corruptTmp = `${target}.corrupt`;
    fs.writeFileSync(corruptTmp, "corrupt replacement bytes");
    fs.renameSync(corruptTmp, target);
    expect(() => getDbState()).toThrow();
    expect(state1.db.open).toBe(true);
    expect(
      (state1.db.prepare("SELECT v FROM t LIMIT 1").get() as { v: string }).v,
    ).toBe("A");

    // 3. Once replaced with a valid DB, reconnect succeeds and defers closing state1.
    fs.renameSync(srcB, target);
    created.splice(created.indexOf(srcB), 1);
    const state2 = getDbState();
    expect(state2).not.toBe(state1);
    expect(state2.db.open).toBe(true);
    expect(
      (state2.db.prepare("SELECT v FROM t LIMIT 1").get() as { v: string }).v,
    ).toBe("B");
    // Old handle remains open synchronously for in-flight callers until setImmediate runs.
    expect(state1.db.open).toBe(true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(state1.db.open).toBe(false);
  });
});

describe("web/lib DB access boundary", () => {
  it("forbids importing or calling getDb/getDbState inside web/lib outside db.ts", () => {
    const libRoot = path.resolve(__dirname, "..");
    const violations: string[] = [];

    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "__tests__") continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!/\.(ts|tsx)$/.test(entry.name)) continue;
        if (full === path.join(libRoot, "db.ts")) continue;

        const src = fs.readFileSync(full, "utf8");
        // Strip block and line comments before checking code references.
        const codeOnly = src
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/\/\/[^\n]*/g, "");
        const match = codeOnly.match(
          /\b(getDb|getDbState|getMetaStatus|getOverviewStatus)\b/,
        );
        if (match) {
          violations.push(`${path.relative(libRoot, full)}: ${match[1]}`);
        }
      }
    };

    walk(libRoot);
    expect(violations).toEqual([]);
  });
});

describe("tableExists", () => {
  it("checks main and attached schemas and handles injected names safely", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sspsygene-tbl-"));
    const mainPath = path.join(tmpDir, "main.db");
    const metaPath = path.join(tmpDir, "meta.db");
    const ovPath = path.join(tmpDir, "ov.db");
    try {
      const mainInit = new Database(mainPath);
      mainInit.exec("CREATE TABLE t (id INTEGER)");
      mainInit.close();

      const metaInit = new Database(metaPath);
      metaInit.exec("CREATE TABLE m_tbl (id INTEGER)");
      metaInit.close();

      const ovInit = new Database(ovPath);
      ovInit.exec("CREATE TABLE o_tbl (id INTEGER)");
      ovInit.close();

      const db = new Database(mainPath, { readonly: true });
      try {
        const { tableExists } = await import("@/lib/db");
        expect(tableExists(db, "t")).toBe(true);
        expect(tableExists(db, "t", "main")).toBe(true);
        expect(tableExists(db, "missing_table")).toBe(false);
        expect(tableExists(db, "t'; DROP TABLE t;--")).toBe(false);
        // Unattached schemas return false cleanly without throwing.
        expect(tableExists(db, "m_tbl", "meta")).toBe(false);
        expect(tableExists(db, "o_tbl", "overview")).toBe(false);

        db.prepare("ATTACH DATABASE ? AS meta").run(metaPath);
        db.prepare("ATTACH DATABASE ? AS overview").run(ovPath);
        expect(tableExists(db, "m_tbl", "meta")).toBe(true);
        expect(tableExists(db, "missing", "meta")).toBe(false);
        expect(tableExists(db, "o_tbl", "overview")).toBe(true);
        expect(tableExists(db, "missing", "overview")).toBe(false);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("columnExists", () => {
  it("returns true for existing columns, false for missing columns, and rejects injected table names", async () => {
    const db = new Database(":memory:");
    try {
      db.exec("CREATE TABLE t (id INTEGER, v TEXT)");
      const { columnExists } = await import("@/lib/db");
      expect(columnExists(db, "t", "v")).toBe(true);
      expect(columnExists(db, "t", "missing_col")).toBe(false);
      expect(columnExists(db, "t); DROP TABLE t;--", "v")).toBe(false);
      // Confirm table `t` was never touched.
      const row = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='t'",
        )
        .get() as { name: string } | undefined;
      expect(row?.name).toBe("t");
    } finally {
      db.close();
    }
  });
});
