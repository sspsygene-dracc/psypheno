// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { NextApiRequest, NextApiResponse } from "next";
import Database from "better-sqlite3";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

type Handler = (req: NextApiRequest, res: NextApiResponse) => Promise<void>;

interface TestServer {
  baseUrl: string;
  close: () => Promise<void>;
}

function attachNextAdapter(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): { nextReq: NextApiRequest; nextRes: NextApiResponse } {
  const rawUrl = req.url ?? "/";
  const qIdx = rawUrl.indexOf("?");
  const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  const prefix = "/api/download";
  let pathSegments: string[] | undefined;
  if (pathname === prefix || pathname === `${prefix}/`) {
    pathSegments = undefined;
  } else if (pathname.startsWith(`${prefix}/`)) {
    const rest = pathname.slice(prefix.length + 1);
    pathSegments = rest.split("/").map((seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    });
  }

  const nextReq = req as unknown as NextApiRequest;
  nextReq.query = pathSegments !== undefined ? { path: pathSegments } : {};
  nextReq.cookies = {};
  nextReq.body = undefined;

  const nextRes = res as unknown as NextApiResponse;
  nextRes.status = (code: number) => {
    res.statusCode = code;
    return nextRes;
  };
  nextRes.json = (body: unknown) => {
    if (!res.hasHeader("Content-Type")) {
      res.setHeader("Content-Type", "application/json");
    }
    res.end(JSON.stringify(body));
    return nextRes;
  };
  nextRes.send = (body: unknown) => {
    if (Buffer.isBuffer(body) || typeof body === "string") {
      res.end(body);
    } else {
      res.end(JSON.stringify(body));
    }
    return nextRes;
  };
  return { nextReq, nextRes };
}

async function startServer(handler: Handler): Promise<TestServer> {
  const server = http.createServer((req, res) => {
    const { nextReq, nextRes } = attachNextAdapter(req, res);
    void handler(nextReq, nextRes);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Unexpected server address");
  }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function createFixture(root: string): {
  dbPath: string;
  exportsDir: string;
  recordFile: (relPath: string, contentType: string, body: Buffer | string) => string;
} {
  const dbDir = path.join(root, "db");
  const exportsDir = path.join(dbDir, "exports");
  fs.mkdirSync(path.join(exportsDir, "tables"), { recursive: true });
  fs.mkdirSync(path.join(exportsDir, "metadata"), { recursive: true });
  fs.mkdirSync(path.join(exportsDir, "preprocessing"), { recursive: true });

  const dbPath = path.join(dbDir, "sspsygene.db");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE export_files (
      path TEXT PRIMARY KEY,
      content_type TEXT NOT NULL,
      size INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      last_modified INTEGER NOT NULL
    ) WITHOUT ROWID;
  `);
  db.close();

  const recordFile = (
    relPath: string,
    contentType: string,
    body: Buffer | string,
  ): string => {
    const buf = typeof body === "string" ? Buffer.from(body, "utf-8") : body;
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    const target = path.join(exportsDir, relPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, buf);
    const wdb = new Database(dbPath);
    wdb
      .prepare(
        "INSERT OR REPLACE INTO export_files (path, content_type, size, sha256, last_modified) VALUES (?, ?, ?, ?, ?)",
      )
      .run(relPath, contentType, buf.length, sha256, 1700000000);
    wdb.close();
    return sha256;
  };

  return { dbPath, exportsDir, recordFile };
}

describe("/api/download/[...path]", () => {
  let tmpRoot: string;
  let server: TestServer | null = null;
  const origEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sspsygene-dl-test-"));
    delete process.env.SSPSYGENE_EXPORTS_DIR;
  });

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
    process.env = { ...origEnv };
    vi.restoreAllMocks();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("returns 405 with Allow: GET, HEAD for non-GET/HEAD methods", async () => {
    const { dbPath } = createFixture(tmpRoot);
    process.env.SSPSYGENE_DATA_DB = dbPath;
    const { default: handler } = await import("@/pages/api/download/[...path]");
    server = await startServer(handler);

    for (const method of ["POST", "PUT", "DELETE"]) {
      const res = await fetch(`${server.baseUrl}/api/download/README.txt`, {
        method,
      });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, HEAD");
    }
  });

  it("rejects missing, dot, traversal, slash/backslash, and control-char paths with 400", async () => {
    const { dbPath } = createFixture(tmpRoot);
    process.env.SSPSYGENE_DATA_DB = dbPath;
    const { default: handler } = await import("@/pages/api/download/[...path]");

    const invokeDirect = async (queryPath: unknown) => {
      let statusCode = 0;
      let jsonBody: unknown;
      const req = {
        method: "GET",
        query: queryPath === undefined ? {} : { path: queryPath },
        headers: {},
      } as unknown as NextApiRequest;
      const res = {
        setHeader: () => res,
        status: (code: number) => {
          statusCode = code;
          return res;
        },
        json: (body: unknown) => {
          jsonBody = body;
          return res;
        },
        end: () => res,
      } as unknown as NextApiResponse;
      await handler(req, res);
      return { statusCode, jsonBody };
    };

    for (const bad of [
      undefined,
      [],
      [""],
      ["."],
      [".."],
      ["..", "sspsygene.db"],
      ["tables", "..", "secret.txt"],
      ["tables/a.tsv"],
      ["tables\\a.tsv"],
      ["bad\x00name.tsv"],
      ["bad\r\nname.tsv"],
    ]) {
      const { statusCode } = await invokeDirect(bad);
      expect(statusCode, JSON.stringify(bad)).toBe(400);
    }
  });

  it("enforces export_files allowlist and handles missing export_files table cleanly (404)", async () => {
    const { dbPath, exportsDir } = createFixture(tmpRoot);
    fs.writeFileSync(path.join(exportsDir, "unlisted.txt"), "secret");
    process.env.SSPSYGENE_DATA_DB = dbPath;
    const { default: handler } = await import("@/pages/api/download/[...path]");
    server = await startServer(handler);

    const unlisted = await fetch(`${server.baseUrl}/api/download/unlisted.txt`);
    expect(unlisted.status).toBe(404);

    // Drop export_files table -> still 404 (not 500)
    const db = new Database(dbPath);
    db.exec("DROP TABLE export_files");
    db.close();
    const missingTbl = await fetch(`${server.baseUrl}/api/download/README.txt`);
    expect(missingTbl.status).toBe(404);
  });

  it("blocks symlink escapes outside exportsDir with 404", async () => {
    const { dbPath, exportsDir } = createFixture(tmpRoot);
    const outsideSecret = path.join(tmpRoot, "outside-secret.txt");
    fs.writeFileSync(outsideSecret, "TOP_SECRET");

    const linkPath = path.join(exportsDir, "tables", "escape.tsv");
    fs.symlinkSync(outsideSecret, linkPath);
    const sha = crypto.createHash("sha256").update("TOP_SECRET").digest("hex");
    const db = new Database(dbPath);
    db.prepare(
      "INSERT INTO export_files VALUES (?, ?, ?, ?, ?)",
    ).run("tables/escape.tsv", "text/tab-separated-values; charset=utf-8", 10, sha, 1700000000);
    db.close();

    process.env.SSPSYGENE_DATA_DB = dbPath;
    const { default: handler } = await import("@/pages/api/download/[...path]");
    server = await startServer(handler);

    const res = await fetch(`${server.baseUrl}/api/download/tables/escape.tsv`);
    expect(res.status).toBe(404);
    const text = await res.text();
    expect(text).not.toContain("TOP_SECRET");
  });

  it("serves 200 through a symlinked exportsDir parent and for hardlinked files", async () => {
    const { dbPath, exportsDir, recordFile } = createFixture(tmpRoot);
    const realParent = path.join(tmpRoot, "real_exports_storage");
    fs.mkdirSync(realParent, { recursive: true });

    const hardlinkSource = path.join(tmpRoot, "hardlink_source.tsv");
    fs.writeFileSync(hardlinkSource, "id\tgene\n1\tTCF4\n");
    const buf = fs.readFileSync(hardlinkSource);
    const sha = crypto.createHash("sha256").update(buf).digest("hex");

    // Move exportsDir to realParent/exports and symlink db/exports -> realParent/exports
    const movedExports = path.join(realParent, "exports");
    fs.renameSync(exportsDir, movedExports);
    fs.symlinkSync(movedExports, exportsDir);

    const linkedTarget = path.join(movedExports, "tables", "linked.tsv");
    fs.linkSync(hardlinkSource, linkedTarget);
    const db = new Database(dbPath);
    db.prepare(
      "INSERT INTO export_files VALUES (?, ?, ?, ?, ?)",
    ).run(
      "tables/linked.tsv",
      "text/tab-separated-values; charset=utf-8",
      buf.length,
      sha,
      1700000000,
    );
    db.close();

    recordFile("README.txt", "text/plain; charset=utf-8", "readme");

    process.env.SSPSYGENE_DATA_DB = dbPath;
    const { default: handler } = await import("@/pages/api/download/[...path]");
    server = await startServer(handler);

    const res = await fetch(`${server.baseUrl}/api/download/tables/linked.tsv`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("id\tgene\n1\tTCF4\n");
  });

  it("resolves SSPSYGENE_EXPORTS_DIR override vs sibling <db_dir>/exports", async () => {
    const { dbPath } = createFixture(tmpRoot);
    const customExports = path.join(tmpRoot, "custom-exports");
    fs.mkdirSync(customExports, { recursive: true });
    const body = "override-readme";
    fs.writeFileSync(path.join(customExports, "README.txt"), body);
    const sha = crypto.createHash("sha256").update(body).digest("hex");

    const db = new Database(dbPath);
    db.prepare("INSERT INTO export_files VALUES (?, ?, ?, ?, ?)").run(
      "README.txt",
      "text/plain; charset=utf-8",
      body.length,
      sha,
      1700000000,
    );
    db.close();

    process.env.SSPSYGENE_DATA_DB = dbPath;
    process.env.SSPSYGENE_EXPORTS_DIR = customExports;
    const { default: handler } = await import("@/pages/api/download/[...path]");
    server = await startServer(handler);

    const res = await fetch(`${server.baseUrl}/api/download/README.txt`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("override-readme");
  });

  it("sets headers, rewrites preprocessing filename, and supports ETag / If-None-Match 304", async () => {
    const { dbPath, recordFile } = createFixture(tmpRoot);
    const tsvSha = recordFile(
      "tables/a.tsv",
      "text/tab-separated-values; charset=utf-8",
      "gene\nFOXG1\n",
    );
    recordFile("metadata/a.yaml", "application/x-yaml; charset=utf-8", "table: a\n");
    recordFile(
      "preprocessing/a.yaml",
      "application/x-yaml; charset=utf-8",
      "actions: []\n",
    );
    recordFile("manifest.tsv", "text/tab-separated-values; charset=utf-8", "table_name\na\n");
    recordFile("README.txt", "text/plain; charset=utf-8", "hello\n");
    recordFile("all-tables.zip", "application/zip", Buffer.from("PK\x05\x06" + "\x00".repeat(18)));

    process.env.SSPSYGENE_DATA_DB = dbPath;
    const { default: handler } = await import("@/pages/api/download/[...path]");
    server = await startServer(handler);

    const tsvRes = await fetch(`${server.baseUrl}/api/download/tables/a.tsv`);
    expect(tsvRes.status).toBe(200);
    expect(tsvRes.headers.get("content-type")).toBe(
      "text/tab-separated-values; charset=utf-8",
    );
    expect(tsvRes.headers.get("content-disposition")).toBe(
      'attachment; filename="a.tsv"',
    );
    expect(tsvRes.headers.get("cache-control")).toBe(
      "public, max-age=300, must-revalidate",
    );
    expect(tsvRes.headers.get("etag")).toBe(`"${tsvSha}"`);
    expect(tsvRes.headers.get("last-modified")).toBe(
      new Date(1700000000 * 1000).toUTCString(),
    );
    expect(await tsvRes.text()).toBe("gene\nFOXG1\n");

    const notMod = await fetch(`${server.baseUrl}/api/download/tables/a.tsv`, {
      headers: { "If-None-Match": `"${tsvSha}"` },
    });
    expect(notMod.status).toBe(304);
    expect(await notMod.text()).toBe("");

    const ppRes = await fetch(`${server.baseUrl}/api/download/preprocessing/a.yaml`);
    expect(ppRes.status).toBe(200);
    expect(ppRes.headers.get("content-disposition")).toBe(
      'attachment; filename="a_preprocessing.yaml"',
    );

    const zipRes = await fetch(`${server.baseUrl}/api/download/all-tables.zip`);
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers.get("content-type")).toBe("application/zip");
  });

  it("handles HEAD metadata-only with 0-byte body and never calls createReadStream", async () => {
    const { dbPath, recordFile } = createFixture(tmpRoot);
    const payload = "x".repeat(64 * 1024);
    recordFile(
      "tables/big.tsv",
      "text/tab-separated-values; charset=utf-8",
      payload,
    );

    process.env.SSPSYGENE_DATA_DB = dbPath;
    const { default: handler } = await import("@/pages/api/download/[...path]");
    server = await startServer(handler);

    // Spy on fs.promises.open to wrap the returned FileHandle and assert
    // createReadStream is never invoked on HEAD.
    let readStreamCalls = 0;
    const origOpen = fs.promises.open;
    vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
      const fh = await origOpen(...args);
      const origCreate = fh.createReadStream.bind(fh);
      fh.createReadStream = ((...streamArgs: Parameters<typeof fh.createReadStream>) => {
        readStreamCalls += 1;
        return origCreate(...streamArgs);
      }) as typeof fh.createReadStream;
      return fh;
    });

    const headStatic = await fetch(`${server.baseUrl}/api/download/tables/big.tsv`, {
      method: "HEAD",
    });
    expect(headStatic.status).toBe(200);
    expect(headStatic.headers.get("content-length")).toBe(String(payload.length));
    expect((await headStatic.arrayBuffer()).byteLength).toBe(0);

    const headDb = await fetch(`${server.baseUrl}/api/download/sspsygene.db`, {
      method: "HEAD",
    });
    expect(headDb.status).toBe(200);
    expect(headDb.headers.get("content-length")).toBe(
      String(fs.statSync(dbPath).size),
    );
    expect((await headDb.arrayBuffer()).byteLength).toBe(0);
    expect(readStreamCalls).toBe(0);
  });

  it("handles sspsygene.db missing env/file, atomic swap without TOCTOU, and mid-stream client abort", async () => {
    delete process.env.SSPSYGENE_DATA_DB;
    const { default: handler } = await import("@/pages/api/download/[...path]");
    server = await startServer(handler);

    const missingEnv = await fetch(`${server.baseUrl}/api/download/sspsygene.db`);
    expect(missingEnv.status).toBe(500);

    const missingPath = path.join(tmpRoot, "does-not-exist.db");
    process.env.SSPSYGENE_DATA_DB = missingPath;
    const missingFile = await fetch(`${server.baseUrl}/api/download/sspsygene.db`);
    expect(missingFile.status).toBe(404);

    // Create a multi-MB DB file to exercise streaming, abort, and atomic swap.
    const bigDb = path.join(tmpRoot, "big.db");
    const origPayload = Buffer.alloc(4 * 1024 * 1024, 0x41);
    fs.writeFileSync(bigDb, origPayload);
    process.env.SSPSYGENE_DATA_DB = bigDb;

    // 1. Mid-stream abort via AbortController settles cleanly and leaves server healthy.
    const ac = new AbortController();
    let abortedOrFailed = false;
    try {
      const resp = await fetch(`${server.baseUrl}/api/download/sspsygene.db`, {
        signal: ac.signal,
      });
      const reader = resp.body!.getReader();
      await reader.read();
      ac.abort();
      await reader.read();
    } catch {
      abortedOrFailed = true;
    }
    expect(abortedOrFailed).toBe(true);

    // 2. TOCTOU test: intercept fh.stat() to replace bigDb before createReadStream();
    // because we hold the open FileHandle, headers and body match the original inode!
    const newDb = path.join(tmpRoot, "big.db.new");
    fs.writeFileSync(newDb, Buffer.alloc(1024, 0x42));
    const origOpen = fs.promises.open;
    let swappedOnce = false;
    vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
      const fh = await origOpen(...args);
      if (!swappedOnce && String(args[0]) === path.resolve(bigDb)) {
        swappedOnce = true;
        const origStat = fh.stat.bind(fh);
        fh.stat = (async (opts?: fs.StatOptions) => {
          const st = await origStat(opts as Parameters<typeof fh.stat>[0]);
          fs.renameSync(newDb, bigDb);
          return st;
        }) as typeof fh.stat;
      }
      return fh;
    });

    const fullRes = await fetch(`${server.baseUrl}/api/download/sspsygene.db`);
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get("content-length")).toBe(
      String(origPayload.length),
    );
    const downloaded = Buffer.from(await fullRes.arrayBuffer());
    expect(downloaded.length).toBe(origPayload.length);
    expect(downloaded[0]).toBe(0x41);
  });

  it("handles pre-first-chunk client abort cleanly without 500 JSON or console.error", async () => {
    const { dbPath, recordFile } = createFixture(tmpRoot);
    recordFile(
      "tables/delayed.tsv",
      "text/tab-separated-values; charset=utf-8",
      "gene\nCHD8\n",
    );

    process.env.SSPSYGENE_DATA_DB = dbPath;
    const { default: handler } = await import("@/pages/api/download/[...path]");

    const statusCalls: number[] = [];
    const jsonCalls: unknown[] = [];
    let activeRes: NextApiResponse | null = null;
    let resolveHandlerDone!: () => void;
    let handlerDone = new Promise<void>((resolve) => {
      resolveHandlerDone = resolve;
    });

    const wrappedHandler: Handler = async (req, res) => {
      activeRes = res;
      const origStatus = res.status.bind(res);
      const origJson = res.json.bind(res);
      res.status = ((code: number) => {
        statusCalls.push(code);
        return origStatus(code);
      }) as NextApiResponse["status"];
      res.json = ((body: unknown) => {
        jsonCalls.push(body);
        return origJson(body);
      }) as NextApiResponse["json"];
      try {
        await handler(req, res);
      } finally {
        resolveHandlerDone();
      }
    };

    server = await startServer(wrappedHandler);

    let resolveStreamCreated!: () => void;
    const streamCreated = new Promise<void>((resolve) => {
      resolveStreamCreated = resolve;
    });

    const origOpen = fs.promises.open;
    let interceptMode: "abort" | "eio" | "none" = "abort";
    vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
      const fh = await origOpen(...args);
      if (interceptMode !== "none") {
        const mode = interceptMode;
        interceptMode = "none";
        fh.createReadStream = (() => {
          const delayed = new Readable({
            read() {
              if (mode === "eio") {
                queueMicrotask(() => {
                  delayed.destroy(
                    Object.assign(new Error("simulated I/O failure"), {
                      code: "EIO",
                    }),
                  );
                });
              }
            },
          });
          resolveStreamCreated();
          return delayed as unknown as fs.ReadStream;
        }) as typeof fh.createReadStream;
      }
      return fh;
    });

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // 1. Client aborts before the first chunk is written (res.headersSent is still false).
    const clientReq = http.get(
      `${server.baseUrl}/api/download/tables/delayed.tsv`,
    );
    clientReq.on("error", () => {});

    await streamCreated;
    expect(activeRes).not.toBeNull();
    expect(activeRes!.headersSent).toBe(false);

    clientReq.destroy();
    await handlerDone;

    expect(statusCalls).toEqual([]);
    expect(jsonCalls).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();

    // 2. Non-abort stream error (e.g. EIO) still logs console.error and settles cleanly.
    interceptMode = "eio";
    handlerDone = new Promise<void>((resolve) => {
      resolveHandlerDone = resolve;
    });
    await expect(
      fetch(`${server.baseUrl}/api/download/tables/delayed.tsv`),
    ).rejects.toThrow();
    await handlerDone;
    expect(statusCalls).toEqual([]);
    expect(errorSpy).toHaveBeenCalledTimes(1);

    // 3. Subsequent normal download succeeds with 200.
    const okRes = await fetch(
      `${server.baseUrl}/api/download/tables/delayed.tsv`,
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toBe("gene\nCHD8\n");
  });

  it("streams large binary archives without ever calling res.send() (avoids Next.js Buffer JSON.stringify OOM)", async () => {
    const { dbPath, recordFile } = createFixture(tmpRoot);
    // Multi-MB payload with ZIP magic header (`PK\x03\x04`) and varied bytes.
    const zipBytes = Buffer.alloc(6 * 1024 * 1024);
    zipBytes[0] = 0x50;
    zipBytes[1] = 0x4b;
    zipBytes[2] = 0x03;
    zipBytes[3] = 0x04;
    for (let i = 4; i < zipBytes.length; i += 4096) {
      zipBytes[i] = i & 0xff;
    }
    const sha = recordFile("all-tables.zip", "application/zip", zipBytes);

    process.env.SSPSYGENE_DATA_DB = dbPath;
    const { default: handler } = await import("@/pages/api/download/[...path]");

    let sendCalls = 0;
    const guardedHandler: Handler = async (req, res) => {
      res.send = (() => {
        sendCalls += 1;
        throw new Error(
          "res.send() must not be used for downloads; stream via FileHandle instead",
        );
      }) as NextApiResponse["send"];
      await handler(req, res);
    };
    server = await startServer(guardedHandler);

    const zipRes = await fetch(`${server.baseUrl}/api/download/all-tables.zip`);
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers.get("content-type")).toBe("application/zip");
    expect(zipRes.headers.get("content-length")).toBe(String(zipBytes.length));
    expect(zipRes.headers.get("etag")).toBe(`"${sha}"`);
    const downloadedZip = Buffer.from(await zipRes.arrayBuffer());
    expect(downloadedZip.length).toBe(zipBytes.length);
    expect(downloadedZip.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true);

    const dbRes = await fetch(`${server.baseUrl}/api/download/sspsygene.db`);
    expect(dbRes.status).toBe(200);
    const downloadedDb = Buffer.from(await dbRes.arrayBuffer());
    expect(downloadedDb.subarray(0, 16).toString("utf-8")).toBe("SQLite format 3\0");

    expect(sendCalls).toBe(0);
  });
});
