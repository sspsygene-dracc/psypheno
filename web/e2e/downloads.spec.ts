import { test, expect } from "@playwright/test";

// End-to-end verification of `/download` and `/api/download/[...path]`.
//
// Exercises the real Next.js server (not mocked unit handlers) including:
//   - HEAD on every download link advertised on `/download`
//   - Full streaming GET of `all-tables.zip` and the largest per-table TSV
//     (catches OOM / Next.js Buffer JSON.stringify crashes and truncated bodies)
//   - Content & header checks for manifest, README, ensembl map, metadata,
//     preprocessing YAML, and SQLite DB magic bytes + clean mid-stream abort
//   - Post-download health probe to confirm the server stayed alive.

type DatasetSummary = {
  table_name: string;
  has_preprocessing?: boolean;
};

function buildFetchArgs(
  baseURL: string,
  relPath: string,
): { url: string; headers: Record<string, string> } {
  const parsed = new URL(relPath, baseURL);
  // Request identity encoding so Next.js / Apache preserve Content-Length on
  // text downloads (TSV/YAML/TXT) and streamed byte counts match stat.size.
  const headers: Record<string, string> = {
    "Accept-Encoding": "identity",
  };
  if (parsed.username || parsed.password) {
    const token = Buffer.from(
      `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`,
    ).toString("base64");
    headers.Authorization = `Basic ${token}`;
    parsed.username = "";
    parsed.password = "";
  }
  return { url: parsed.toString(), headers };
}

async function streamDownload(
  baseURL: string,
  relPath: string,
  opts: { maxBytesToRead?: number } = {},
): Promise<{
  status: number;
  headers: Headers;
  totalBytes: number;
  headBytes: Buffer;
}> {
  const { url, headers } = buildFetchArgs(baseURL, relPath);
  const ac = new AbortController();
  const res = await fetch(url, { headers, signal: ac.signal });
  const status = res.status;
  const respHeaders = res.headers;

  if (!res.body) {
    return {
      status,
      headers: respHeaders,
      totalBytes: 0,
      headBytes: Buffer.alloc(0),
    };
  }

  const reader = res.body.getReader();
  const headChunks: Buffer[] = [];
  let headLen = 0;
  const headCap = 4096;
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (headLen < headCap) {
          const take = Math.min(value.byteLength, headCap - headLen);
          headChunks.push(Buffer.from(value.buffer, value.byteOffset, take));
          headLen += take;
        }
        if (
          opts.maxBytesToRead !== undefined &&
          totalBytes >= opts.maxBytesToRead
        ) {
          ac.abort();
          break;
        }
      }
    }
  } catch (err) {
    if (opts.maxBytesToRead === undefined) {
      throw err;
    }
    // Aborting intentionally after reading the requested prefix may reject.
    if (!(err instanceof Error) || err.name !== "AbortError") {
      // Ignore abort-related errors when we explicitly triggered ac.abort().
      if (!ac.signal.aborted) {
        throw err;
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore cancel errors on aborted streams
    }
  }

  return {
    status,
    headers: respHeaders,
    totalBytes,
    headBytes: Buffer.concat(headChunks),
  };
}

async function runPool<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let idx = 0;
  const runners = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (idx < items.length) {
        const current = idx++;
        results[current] = await worker(items[current]);
      }
    },
  );
  await Promise.all(runners);
  return results;
}

test("downloads: every link on /download responds 200 to HEAD with valid Content-Length", async ({
  page,
  baseURL,
}) => {
  test.setTimeout(60_000);
  const origin = baseURL ?? "http://localhost:3000";

  await page.goto("/download");
  // Wait for per-dataset download cards to finish rendering.
  await expect(
    page.locator('a[href^="/api/download/tables/"]').first(),
  ).toBeVisible();

  const hrefs = await page
    .locator('a[href^="/api/download/"]')
    .evaluateAll((els) =>
      Array.from(
        new Set(
          els
            .map((el) => el.getAttribute("href"))
            .filter((h): h is string => Boolean(h)),
        ),
      ),
    );

  expect(hrefs).toContain("/api/download/all-tables.zip");
  expect(hrefs).toContain("/api/download/sspsygene.db");
  expect(hrefs).toContain("/api/download/ensembl_to_symbol.tsv");
  expect(hrefs).toContain("/api/download/manifest.tsv");
  expect(hrefs).toContain("/api/download/README.txt");
  expect(hrefs.length).toBeGreaterThan(5);

  const failures: string[] = [];
  await runPool(hrefs, 8, async (href) => {
    const { url, headers } = buildFetchArgs(origin, href);
    const res = await fetch(url, { method: "HEAD", headers });
    const cl = Number(res.headers.get("content-length") ?? "-1");
    const cd = res.headers.get("content-disposition") ?? "";
    if (res.status !== 200) {
      failures.push(`${href}: HTTP ${res.status}`);
    } else if (!Number.isFinite(cl) || cl <= 0) {
      failures.push(`${href}: invalid Content-Length (${res.headers.get("content-length")})`);
    } else if (!cd.startsWith("attachment; filename=")) {
      failures.push(`${href}: missing attachment Content-Disposition (${cd})`);
    }
  });

  expect(
    failures,
    `${failures.length} download link(s) failed HEAD check:\n${failures.slice(0, 20).join("\n")}`,
  ).toEqual([]);
});

test("downloads: bundle metadata and per-dataset files stream complete, valid bodies", async ({
  baseURL,
}) => {
  const origin = baseURL ?? "http://localhost:3000";
  const dsArgs = buildFetchArgs(origin, "/api/full-datasets");
  const dsRes = await fetch(dsArgs.url, { headers: dsArgs.headers });
  expect(dsRes.status).toBe(200);
  const { datasets } = (await dsRes.json()) as { datasets: DatasetSummary[] };
  expect(datasets.length).toBeGreaterThan(0);

  // 1. manifest.tsv lists every dataset returned by /api/full-datasets.
  const manifest = await streamDownload(origin, "/api/download/manifest.tsv");
  expect(manifest.status).toBe(200);
  const manifestCl = Number(manifest.headers.get("content-length"));
  expect(manifest.totalBytes).toBe(manifestCl);
  const manifestText = await (
    await fetch(
      buildFetchArgs(origin, "/api/download/manifest.tsv").url,
      { headers: buildFetchArgs(origin, "/api/download/manifest.tsv").headers },
    )
  ).text();
  expect(manifestText.startsWith("table_name\t")).toBe(true);
  for (const ds of datasets) {
    expect(manifestText).toContain(`${ds.table_name}\t`);
  }

  // 2. README.txt and ensembl_to_symbol.tsv.
  const readme = await streamDownload(origin, "/api/download/README.txt");
  expect(readme.status).toBe(200);
  expect(readme.totalBytes).toBe(Number(readme.headers.get("content-length")));
  expect(readme.headBytes.toString("utf-8")).toContain("SSPsyGene");

  const ensembl = await streamDownload(
    origin,
    "/api/download/ensembl_to_symbol.tsv",
  );
  expect(ensembl.status).toBe(200);
  expect(ensembl.totalBytes).toBe(Number(ensembl.headers.get("content-length")));
  expect(ensembl.headBytes.toString("utf-8").startsWith("ensembl_id\tsymbol")).toBe(
    true,
  );

  // 3. Per-dataset metadata YAML and preprocessing YAML (when present).
  const first = datasets[0];
  const meta = await streamDownload(
    origin,
    `/api/download/metadata/${encodeURIComponent(first.table_name)}.yaml`,
  );
  expect(meta.status).toBe(200);
  expect(meta.totalBytes).toBe(Number(meta.headers.get("content-length")));
  expect(meta.headBytes.toString("utf-8")).toContain(`table: ${first.table_name}`);

  const withPreproc = datasets.find((d) => d.has_preprocessing);
  if (withPreproc) {
    const pp = await streamDownload(
      origin,
      `/api/download/preprocessing/${encodeURIComponent(withPreproc.table_name)}.yaml`,
    );
    expect(pp.status).toBe(200);
    expect(pp.totalBytes).toBe(Number(pp.headers.get("content-length")));
    expect(pp.headers.get("content-disposition")).toBe(
      `attachment; filename="${withPreproc.table_name}_preprocessing.yaml"`,
    );
  }
});

test("downloads: all-tables.zip, largest table TSV, and sspsygene.db stream cleanly without crashing server", async ({
  baseURL,
}) => {
  // Large archives (~300–600 MB) stream in a few seconds locally / on LAN,
  // but allow generous headroom for remote E2E_BASE_URL runs.
  test.setTimeout(180_000);
  const origin = baseURL ?? "http://localhost:3000";

  // 1. Stream all-tables.zip completely and verify ZIP magic + exact byte count.
  const zip = await streamDownload(origin, "/api/download/all-tables.zip");
  expect(zip.status).toBe(200);
  expect(zip.headers.get("content-type")).toBe("application/zip");
  const zipCl = Number(zip.headers.get("content-length"));
  expect(zipCl).toBeGreaterThan(0);
  expect(zip.totalBytes).toBe(zipCl);
  const magic = zip.headBytes.subarray(0, 4);
  const isZipMagic =
    magic.equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) ||
    magic.equals(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(isZipMagic, `unexpected ZIP magic bytes: ${magic.toString("hex")}`).toBe(
    true,
  );

  // 2. Find the largest per-table TSV via HEAD and stream it to EOF.
  const dsArgs = buildFetchArgs(origin, "/api/full-datasets");
  const dsRes = await fetch(dsArgs.url, { headers: dsArgs.headers });
  expect(dsRes.status).toBe(200);
  const { datasets } = (await dsRes.json()) as { datasets: DatasetSummary[] };

  const sizes = await runPool(datasets, 8, async (ds) => {
    const href = `/api/download/tables/${encodeURIComponent(ds.table_name)}.tsv`;
    const { url, headers } = buildFetchArgs(origin, href);
    const res = await fetch(url, { method: "HEAD", headers });
    return {
      href,
      size: res.status === 200 ? Number(res.headers.get("content-length") ?? "0") : -1,
    };
  });
  const largest = sizes.reduce((best, cur) =>
    cur.size > best.size ? cur : best,
  );
  expect(largest.size).toBeGreaterThan(0);

  const largestTsv = await streamDownload(origin, largest.href);
  expect(largestTsv.status).toBe(200);
  expect(largestTsv.totalBytes).toBe(largest.size);
  const firstLine = largestTsv.headBytes.toString("utf-8").split("\n")[0] ?? "";
  expect(firstLine.trim().length).toBeGreaterThan(0);

  // 3. Stream prefix of sspsygene.db, verify SQLite header, abort cleanly.
  const db = await streamDownload(origin, "/api/download/sspsygene.db", {
    maxBytesToRead: 64 * 1024,
  });
  expect(db.status).toBe(200);
  expect(db.headers.get("content-type")).toBe("application/vnd.sqlite3");
  expect(Number(db.headers.get("content-length"))).toBeGreaterThan(0);
  expect(db.headBytes.subarray(0, 16).toString("utf-8")).toBe(
    "SQLite format 3\0",
  );

  // 4. Confirm the server is still healthy after large downloads + abort.
  const health = await fetch(dsArgs.url, { headers: dsArgs.headers });
  expect(health.status).toBe(200);
});

test("downloads: missing file returns 404 and unsupported method returns 405", async ({
  baseURL,
}) => {
  const origin = baseURL ?? "http://localhost:3000";

  const missing = buildFetchArgs(origin, "/api/download/no-such-file.tsv");
  const missingRes = await fetch(missing.url, { headers: missing.headers });
  expect(missingRes.status).toBe(404);

  const post = buildFetchArgs(origin, "/api/download/README.txt");
  const postRes = await fetch(post.url, { method: "POST", headers: post.headers });
  expect(postRes.status).toBe(405);
  expect(postRes.headers.get("allow")).toBe("GET, HEAD");
});
