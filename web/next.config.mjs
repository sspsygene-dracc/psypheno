/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // `next dev` takes a lock on its build directory, so a second dev server —
  // e.g. one pointed at a scratch SSPSYGENE_DATA_DB on another port, to verify
  // a rebuild without disturbing the one on :3000 — refuses to start. Give it
  // its own directory instead:
  //   NEXT_DIST_DIR=.next-scratch SSPSYGENE_DATA_DB=… PORT=3010 npm run dev
  distDir: process.env.NEXT_DIST_DIR || ".next",
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          {
            key: "Referrer-Policy",
            value: "strict-origin-when-cross-origin",
          },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=()",
          },
        ],
      },
    ];
  },
  async redirects() {
    return [
      {
        source: "/combined-pvalues",
        destination: "/most-significant",
        permanent: true,
      },
    ];
  },
  async rewrites() {
    const mdQuery = {
      type: "query",
      key: "format",
      value: "(?:md|markdown|text)",
    };
    const mdAccept = {
      type: "header",
      key: "accept",
      value: ".*text/markdown.*",
    };
    const forBoth = (source, destination, extraHas = []) => [
      { source, has: [...extraHas, mdQuery], destination },
      { source, has: [...extraHas, mdAccept], destination },
    ];
    return {
      beforeFiles: [
        { source: "/llms.txt", destination: "/api/llms-txt" },
        // Home page with a gene / perturbed / target query -> Markdown gene report
        ...forBoth("/", "/api/text/gene", [{ type: "query", key: "gene" }]),
        ...forBoth("/", "/api/text/gene", [{ type: "query", key: "perturbed" }]),
        ...forBoth("/", "/api/text/gene", [{ type: "query", key: "target" }]),
        // Bare home page in Markdown -> /llms.txt index
        ...forBoth("/", "/api/llms-txt"),
        ...forBoth("/full-datasets", "/api/text/dataset"),
        ...forBoth("/matrix", "/api/text/matrix"),
        ...forBoth("/publications", "/api/text/publications"),
        ...forBoth("/regions", "/api/text/regions"),
      ],
    };
  },
};

export default nextConfig;
