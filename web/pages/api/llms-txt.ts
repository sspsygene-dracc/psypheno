import { withApiHandler } from "@/lib/api-handler";
import { getDbState } from "@/lib/db";
import {
  fmtInt,
  formatDbBanner,
  readDbStatus,
  sendMarkdown,
} from "@/lib/markdown/format";

export default withApiHandler(
  {
    methods: ["GET"],
    cache: "none",
    errorLabel: "llms-txt",
  },
  ({ res }) => {
    const state = getDbState();
    const { db } = state;
    const status = readDbStatus(state);
    const tableCount = (
      db.prepare("SELECT COUNT(*) AS n FROM data_tables").get() as { n: number }
    ).n;
    const geneCount = (
      db.prepare("SELECT COUNT(*) AS n FROM central_gene").get() as { n: number }
    ).n;

    const md = [
      "# Psypheno (SSPsyGene Data Portal) — Structured Markdown & Text API",
      "",
      formatDbBanner(status),
      "",
      `Database currently serves **${fmtInt(tableCount)} tables** and **${fmtInt(geneCount)} central genes**.`,
      "",
      "Every major page supports structured Markdown output via `?format=md` or `Accept: text/markdown`, or directly through the `/api/text/*` endpoints below.",
      "",
      "## Markdown Endpoints",
      "",
      "- `GET /api/text/dataset` (or `/full-datasets?format=md`) — Full catalog of loaded tables with row counts, `deployTo`, assay, species, stats columns, and matrix membership. Supports `?filter=<text>` and `?destination=dev|int|prod`.",
      "- `GET /api/text/dataset?table=<TABLE>` (or `/full-datasets?table=<TABLE>&format=md`) — Single-table dossier: metadata, gene link coverage, statistical column min/max/sig/null profile, `fieldLabels` coverage audit, export & matrix status, and top rows (`?limit=1..100`, default 15).",
      "- `GET /api/text/gene?gene=<SYMBOL>` (or `/?gene=<SYMBOL>&format=md`) — Gene report across human/mouse orthologs: overview matrix summary, perturbed vs. measured dataset breakdown, effect-size & significance summaries, and top hits per table. Supports `?direction=all|perturbed|target`, `?table=<TABLE>`, and `?limit=0..50`.",
      "- `GET /api/text/matrix` (or `/matrix?format=md`) — Cross-modality overview matrix summary (modalities, tables, readout counts, collated groups). Add `?gene=<SYMBOL>` for a per-gene slice across Summary and top Expanded cells.",
      "- `GET /api/text/publications` (or `/publications?format=md`) — Publications grouped by DOI plus unpublished / internal tables without a DOI.",
      "- `GET /api/text/regions` (or `/regions?format=md`) — Brain Region View coverage across human and mouse views plus row-level region-annotated tables.",
      "- `GET /api/text/audit` — Automated live QA report checking all tables for empty tables, invalid/out-of-range p-values or FDRs, all-null/constant effects, broken link tables, missing `fieldLabels`, missing exports, and stale derived DBs (`?table=<TABLE>`, `?problemsOnly=1`).",
      "",
      "## JSON Endpoints",
      "",
      "- `GET /api/full-datasets` — All dataset metadata",
      "- `GET /api/dataset-data?tableName=<TABLE>&page=1` — Paginated table rows + filters/sort",
      "- `GET /api/collated-matrix?mode=summary|expanded|collated` — Overview matrix JSON",
      "- `GET /api/effect-distribution?tableName=<TABLE>` — Volcano/histogram distribution JSON",
      "- `GET /api/publications` — Publication metadata JSON",
      "- `GET /api/region-signal?gene=<SYMBOL>` — Per-region quantitative signals JSON",
    ].join("\n");

    sendMarkdown(res, md);
    return res;
  },
);
