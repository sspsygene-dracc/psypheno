/**
 * Streams pre-extracted static export files (per-table TSVs, metadata YAML,
 * preprocessing YAML, manifest, README, all-tables.zip) from the sibling
 * `exports/` directory (or `SSPSYGENE_EXPORTS_DIR`), using the SQLite
 * `export_files` table strictly as a metadata allowlist (`content_type`,
 * `size`, `sha256`, `last_modified`) — never reading large BLOBs.
 *
 * Special case: `/api/download/sspsygene.db` streams the SQLite DB file at
 * `getDbPath()` directly using a single `FileHandle` (`open` + `fh.stat()` +
 * `pipeline`) so concurrent atomic DB swaps never cause `stat`/`open` TOCTOU
 * mismatches or leaked promises/file descriptors on client abort.
 */
import type { NextApiRequest, NextApiResponse } from "next";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { columnExists, getDb, getDbPath } from "@/lib/db";

export const config = {
  api: { bodyParser: false, responseLimit: false },
};

type ExportRow = {
  content_type: string;
  size: number;
  sha256: string | null;
  last_modified: number;
};

function resolveExportsDir(): string {
  const override = process.env.SSPSYGENE_EXPORTS_DIR;
  if (override) {
    return path.resolve(override);
  }
  return path.join(path.dirname(getDbPath()), "exports");
}

function matchesIfNoneMatch(
  headerValue: string | string[] | undefined,
  etag: string,
): boolean {
  if (!headerValue) return false;
  const raw = Array.isArray(headerValue) ? headerValue.join(",") : headerValue;
  const normalizedTarget = etag.trim().replace(/^W\//, "");
  for (const part of raw.split(",")) {
    const token = part.trim();
    if (!token) continue;
    if (token === "*" || token === etag) return true;
    if (token.replace(/^W\//, "") === normalizedTarget) return true;
  }
  return false;
}

function isClientAbortError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  const name = (err as { name?: string } | undefined)?.name;
  return (
    code === "ERR_STREAM_PREMATURE_CLOSE" ||
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "ABORT_ERR" ||
    name === "AbortError"
  );
}

async function streamFileHandle(
  fh: fs.promises.FileHandle,
  req: NextApiRequest,
  res: NextApiResponse,
): Promise<void> {
  if (req.destroyed || res.destroyed || res.writableEnded) {
    if (!res.destroyed && !res.writableEnded) {
      res.destroy();
    }
    return;
  }
  const stream = fh.createReadStream({ autoClose: false });
  let streamErrored = false;
  stream.once("error", () => {
    streamErrored = true;
  });
  try {
    await pipeline(stream, res);
  } catch (err) {
    const isClientAbort =
      isClientAbortError(err) ||
      (!streamErrored && (req.destroyed || res.destroyed));
    if (isClientAbort) {
      if (!res.destroyed && !res.writableEnded) {
        res.destroy();
      }
      return;
    }
    console.error("download stream error", err);
    if (!res.headersSent && !res.destroyed && !res.writableEnded) {
      res.status(500).json({ error: "Download failed" });
    } else if (!res.destroyed) {
      res.destroy();
    }
  }
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
): Promise<void> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("Allow", "GET, HEAD");
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const segments = req.query.path;
  if (!Array.isArray(segments) || segments.length === 0) {
    res.status(400).json({ error: "Missing path" });
    return;
  }

  for (const seg of segments) {
    if (
      typeof seg !== "string" ||
      seg === "" ||
      seg === "." ||
      seg === ".." ||
      seg.includes("/") ||
      seg.includes("\\") ||
      /[\x00-\x1f\x7f]/.test(seg)
    ) {
      res.status(400).json({ error: "Invalid path" });
      return;
    }
  }
  const relPath = segments.join("/");

  if (relPath === "sspsygene.db") {
    await streamDatabaseFile(req, res);
    return;
  }

  let row: ExportRow | undefined;
  let exportsDir: string;
  try {
    const db = getDb();
    exportsDir = resolveExportsDir();
    const hasSha = columnExists(db, "export_files", "sha256");
    const shaExpr = hasSha ? "sha256" : "NULL AS sha256";
    row = db
      .prepare(
        `SELECT content_type, size, ${shaExpr}, last_modified FROM export_files WHERE path = ?`,
      )
      .get(relPath) as ExportRow | undefined;
  } catch (err) {
    // If export_files doesn't exist yet (partial build) or DB is unavailable,
    // respond 404 rather than leaking internal errors.
    console.error("download handler db error", err);
    res.status(404).json({ error: "Not found" });
    return;
  }

  if (!row) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  const base = path.resolve(exportsDir);
  const candidate = path.resolve(base, ...segments);
  if (!candidate.startsWith(base + path.sep)) {
    res.status(400).json({ error: "Invalid path" });
    return;
  }

  let realExportsDir: string;
  let realTarget: string;
  try {
    [realExportsDir, realTarget] = await Promise.all([
      fs.promises.realpath(base),
      fs.promises.realpath(candidate),
    ]);
  } catch {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const resolvedRel = path.relative(realExportsDir, realTarget);
  if (!resolvedRel || resolvedRel.startsWith("..") || path.isAbsolute(resolvedRel)) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  // Distinguish per-table metadata.yaml from per-table preprocessing.yaml
  // in the saved filename — both URL paths end in `<tn>.yaml` and otherwise
  // collide in the user's downloads folder.
  const lastSegment = segments[segments.length - 1] ?? relPath;
  const filename =
    segments[0] === "preprocessing" && lastSegment.endsWith(".yaml")
      ? lastSegment.replace(/\.yaml$/, "_preprocessing.yaml")
      : lastSegment;
  const safeName = filename.replace(/"/g, "");

  let fh: fs.promises.FileHandle | undefined;
  try {
    try {
      fh = await fs.promises.open(realTarget, "r");
    } catch {
      res.status(404).json({ error: "Not found" });
      return;
    }
    const stat = await fh.stat();
    if (!stat.isFile()) {
      res.status(404).json({ error: "Not found" });
      return;
    }

    const lastModMs = row.last_modified ? row.last_modified * 1000 : stat.mtimeMs;
    res.setHeader("Last-Modified", new Date(lastModMs).toUTCString());
    res.setHeader("Cache-Control", "public, max-age=300, must-revalidate");
    if (row.sha256) {
      const etag = `"${row.sha256}"`;
      res.setHeader("ETag", etag);
      if (matchesIfNoneMatch(req.headers["if-none-match"], etag)) {
        res.status(304).end();
        return;
      }
    }

    res.setHeader("Content-Type", row.content_type);
    res.setHeader("Content-Length", String(stat.size));
    res.setHeader("Content-Disposition", `attachment; filename="${safeName}"`);

    if (req.method === "HEAD") {
      res.status(200).end();
      return;
    }

    await streamFileHandle(fh, req, res);
  } finally {
    await fh?.close();
  }
}

async function streamDatabaseFile(
  req: NextApiRequest,
  res: NextApiResponse,
): Promise<void> {
  let dbPath: string;
  try {
    dbPath = getDbPath();
  } catch {
    res.status(500).json({ error: "Server misconfigured" });
    return;
  }

  let fh: fs.promises.FileHandle | undefined;
  try {
    try {
      fh = await fs.promises.open(dbPath, "r");
    } catch {
      res.status(404).json({ error: "Not found" });
      return;
    }
    const stat = await fh.stat();
    if (!stat.isFile()) {
      res.status(404).json({ error: "Not found" });
      return;
    }

    const etag = `W/"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
    res.setHeader("Last-Modified", stat.mtime.toUTCString());
    res.setHeader("Cache-Control", "public, max-age=300, must-revalidate");
    res.setHeader("ETag", etag);
    if (matchesIfNoneMatch(req.headers["if-none-match"], etag)) {
      res.status(304).end();
      return;
    }

    res.setHeader("Content-Type", "application/vnd.sqlite3");
    res.setHeader("Content-Length", String(stat.size));
    res.setHeader("Content-Disposition", 'attachment; filename="sspsygene.db"');

    if (req.method === "HEAD") {
      res.status(200).end();
      return;
    }

    await streamFileHandle(fh, req, res);
  } finally {
    await fh?.close();
  }
}
