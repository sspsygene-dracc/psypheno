import { columnExists, type DbState } from "@/lib/db";
import { loadDestinations } from "@/lib/destinations";
import { parseTags, tagSelectSql, type RawTagColumns } from "@/lib/dataset-tags";
import {
  BRAIN_VIEWS,
  BRAIN_VIEW_LABELS,
  REGIONS,
  placeOnView,
  type RegionDataset,
} from "@/lib/brain-regions";
import { splitCsv } from "@/lib/table-metadata";
import {
  fmtInt,
  formatDbBanner,
  getTableRowCount,
  mdTable,
  readDbStatus,
  truncateText,
} from "@/lib/markdown/format";

interface RegionTableRow extends RawTagColumns {
  table_name: string;
  medium_label: string | null;
  assay: string | null;
  organism: string | null;
  organism_key: string | null;
  gene_species: string | null;
  study_kind: string | null;
}

export function renderRegionsMarkdown(
  state: Pick<DbState, "db" | "meta" | "overview">,
): string {
  const { db } = state;
  const status = readDbStatus(state);
  const destinations = loadDestinations(db);
  const tagColumns = tagSelectSql((c) => columnExists(db, "data_tables", c));
  const optional = (c: string) =>
    columnExists(db, "data_tables", c) ? c : `NULL AS ${c}`;

  const rows = db
    .prepare(
      `SELECT table_name, medium_label, assay, organism, gene_species,
              ${optional("organism_key")}, ${optional("study_kind")}, ${tagColumns}
         FROM data_tables
        ORDER BY table_name ASC`,
    )
    .all() as RegionTableRow[];

  const regionDatasets: Array<{ row: RegionTableRow; rd: RegionDataset }> = rows.map(
    (r) => {
      const tags = parseTags(r);
      const rd: RegionDataset = {
        table_name: r.table_name,
        model_system: tags.model_system,
        anatomy: tags.anatomy,
        anatomy_closure: tags.anatomy_closure,
        anatomy_column: tags.anatomy_column,
        anatomy_map: tags.anatomy_map,
        anatomy_map_closure: tags.anatomy_map_closure,
        organism_key: splitCsv(r.organism_key),
        gene_species: r.gene_species ?? "",
      };
      return { row: r, rd };
    },
  );

  const lines: string[] = [
    "# Psypheno Brain Region View Summary",
    "",
    formatDbBanner(status),
    "",
    `Total loaded tables: **${rows.length}**.`,
  ];

  for (const view of BRAIN_VIEWS) {
    const viewRegions = REGIONS[view];
    const byKey = new Map<string, string[]>();
    const unplaced: string[] = [];

    for (const { row, rd } of regionDatasets) {
      const keys = placeOnView(rd, view);
      if (keys.length === 1 && keys[0] === "none") {
        unplaced.push(row.table_name);
        continue;
      }
      for (const k of keys) {
        if (k === "none") continue;
        const list = byKey.get(k) ?? [];
        list.push(row.table_name);
        byKey.set(k, list);
      }
    }

    lines.push(
      "",
      `## ${BRAIN_VIEW_LABELS[view]} View (${viewRegions.filter((r) => (byKey.get(r.key)?.length ?? 0) > 0).length} active regions, ${unplaced.length} non-regional tables)`,
      "",
      mdTable(
        ["Region Key", "Label", "Kind", "Tables", "Table Names"],
        viewRegions
          .filter((r) => (byKey.get(r.key)?.length ?? 0) > 0)
          .map((r) => {
            const tbls = byKey.get(r.key) ?? [];
            return [
              `\`${r.key}\``,
              r.label,
              r.kind,
              fmtInt(tbls.length),
              truncateText(tbls.map((t) => `\`${t}\``).join(", "), 140),
            ];
          }),
        ["left", "left", "left", "right", "left"],
      ),
    );
  }

  // Also list tables with explicit row-level anatomy_column / anatomy_map
  const rowResolved = regionDatasets.filter((x) => x.rd.anatomy_column);
  if (rowResolved.length > 0) {
    lines.push(
      "",
      `## Row-Level Region-Annotated Tables (${rowResolved.length})`,
      "",
      mdTable(
        ["Table", "deployTo", "Anatomy Column", "Rows", "Title"],
        rowResolved.map(({ row, rd }) => [
          `\`${row.table_name}\``,
          (destinations.get(row.table_name) ?? []).join(",") || "—",
          `\`${rd.anatomy_column}\``,
          fmtInt(getTableRowCount(db, row.table_name)),
          truncateText(row.medium_label ?? row.table_name, 70),
        ]),
        ["left", "left", "left", "right", "left"],
      ),
    );
  }

  return lines.join("\n");
}
