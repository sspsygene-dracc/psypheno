// @vitest-environment node
import { describe, it, expect } from "vitest";
import nextConfig from "../../next.config.mjs";

describe("next.config.mjs", () => {
  it("disables X-Powered-By", () => {
    expect(nextConfig.poweredByHeader).toBe(false);
  });

  it("configures security headers for all routes", async () => {
    expect(typeof nextConfig.headers).toBe("function");
    const rules = await nextConfig.headers!();
    expect(rules).toHaveLength(1);
    expect(rules[0].source).toBe("/(.*)");
    const map = new Map(
      rules[0].headers.map((h: { key: string; value: string }) => [
        h.key,
        h.value,
      ]),
    );
    expect(map.get("X-Content-Type-Options")).toBe("nosniff");
    expect(map.get("X-Frame-Options")).toBe("DENY");
    expect(map.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(map.get("Permissions-Policy")).toBe(
      "camera=(), microphone=(), geolocation=()",
    );
  });

  it("preserves /combined-pvalues permanent redirect", async () => {
    expect(typeof nextConfig.redirects).toBe("function");
    const redirects = await nextConfig.redirects!();
    expect(redirects).toEqual([
      {
        source: "/combined-pvalues",
        destination: "/most-significant",
        permanent: true,
      },
    ]);
  });

  it("configures /llms.txt and Markdown content-negotiation rewrites in beforeFiles", async () => {
    expect(typeof nextConfig.rewrites).toBe("function");
    const res = (await nextConfig.rewrites!()) as {
      beforeFiles: Array<{ source: string; destination: string }>;
    };
    const rewrites = res.beforeFiles;
    expect(Array.isArray(rewrites)).toBe(true);
    expect(rewrites.some((r) => r.source === "/llms.txt" && r.destination === "/api/llms-txt")).toBe(
      true,
    );
    expect(
      rewrites.some(
        (r) => r.source === "/full-datasets" && r.destination === "/api/text/dataset",
      ),
    ).toBe(true);
    expect(
      rewrites.some(
        (r) => r.source === "/matrix" && r.destination === "/api/text/matrix",
      ),
    ).toBe(true);
  });
});
