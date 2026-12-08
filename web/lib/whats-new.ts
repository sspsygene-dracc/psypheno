// Homepage "What's new" feed builder.
//
// Design rules:
//   1. Dataset highlights are NEVER hardcoded here — they are derived purely
//      from `/api/dataset-changelog`, which queries the current instance's
//      SQLite DB. Because prod's DB is subsetted strictly by `deployTo`,
//      dev/int-only datasets can never leak into prod's UI or compiled JS bundle.
//   2. Only site-wide UI features live in `FEATURE_NEWS_ITEMS` below, each with
//      an ISO `date`. Features older than `FEATURE_MAX_AGE_DAYS` relative to the
//      newest activity automatically age out so the box never goes stale.
//   3. `test_repo_integrity.py` enforces both rules: no non-prod dataset/table
//      names in `web/pages/` or `web/lib/`, and every feature `href` must match
//      an existing route in `web/pages/`.

export type FeatureNewsItem = {
  /** ISO date ("YYYY-MM-DD") when the feature shipped. */
  date: string;
  title: string;
  href: string;
  blurb: string;
};

export const FEATURE_NEWS_ITEMS: FeatureNewsItem[] = [
  {
    date: "2026-12-08",
    title: "Brain Region View",
    href: "/regions",
    blurb:
      "explore where consortium datasets and gene perturbation effects map across human and mouse brain anatomy.",
  },
  {
    date: "2026-11-01",
    title: "Overview matrix",
    href: "/matrix",
    blurb:
      "which perturbed SSPsyGene genes have data in which study, plus a view by readout across studies.",
  },
];

export type ChangelogApiEntry = {
  date?: string | null;
  message?: string | null;
  table_name?: string;
  is_initial?: number;
  dataset?: string | null;
  short_label?: string | null;
  medium_label?: string | null;
  include_in_overview_matrix?: number | null;
  destinations?: string[] | null;
};

export type DisplayNewsItem = {
  key: string;
  date: string;
  title: string;
  href: string;
  blurb: string;
  badge?: string;
};

const FEATURE_MAX_AGE_DAYS = 90;
const DATASET_MAX_AGE_DAYS = 90;
const MAX_DISPLAY_ITEMS = 5;
const MAX_FEATURE_ITEMS = 2;

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

function parseIsoDay(iso: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000;
}

export function formatMonthYear(isoDate: string): string {
  const m = /^(\d{4})-(\d{2})/.exec(isoDate);
  if (!m) return "";
  const monthIdx = Number(m[2]) - 1;
  const month = MONTH_NAMES[monthIdx];
  return month ? `${month} ${m[1]}` : m[1];
}

function summarizeChangelogMessage(msg: string | null | undefined): string {
  if (!msg) return "newly added dataset.";
  let cleaned = msg
    .replace(/^Initial\s+(?:dev-only\s+)?(?:L4\s+)?(?:data\s+)?load\s*[—–-]\s*/i, "")
    .trim();
  // Trim to the first sentence or ~140 chars so bullets stay scannable.
  const dotIdx = cleaned.indexOf(". ");
  if (dotIdx > 20 && dotIdx <= 145) {
    cleaned = cleaned.slice(0, dotIdx + 1);
  } else if (cleaned.length > 145) {
    const cut = cleaned.lastIndexOf(" ", 142);
    cleaned = `${cleaned.slice(0, cut > 60 ? cut : 142)}…`;
  }
  if (!cleaned) return "newly added dataset.";
  // Lowercase leading word when it isn't an acronym/gene/number so it reads
  // smoothly after the em-dash ("Title — blurb").
  if (/^[A-Z][a-z]/.test(cleaned) && !/^[A-Z][a-z]{2,}\s+\d{4}/.test(cleaned)) {
    cleaned = cleaned[0].toLowerCase() + cleaned.slice(1);
  }
  return /[.!?…]$/.test(cleaned) ? cleaned : `${cleaned}.`;
}

function destinationBadge(destinations: string[] | null | undefined): string | undefined {
  if (!Array.isArray(destinations) || destinations.length === 0) return undefined;
  if (destinations.includes("prod")) return undefined;
  if (destinations.includes("int")) return "internal preview";
  return "dev preview";
}

/**
 * Merge recent dated UI features with newly added datasets from the current
 * instance's `/api/dataset-changelog` feed.
 */
export function buildWhatsNew(entries: ChangelogApiEntry[] | null): {
  headerDate: string;
  items: DisplayNewsItem[];
} {
  // Collect newly added tables (is_initial === 1), grouped by dataset so
  // multi-table additions (e.g. a screen + validation table) appear once.
  type DatasetGroup = {
    datasetKey: string;
    date: string;
    primary: ChangelogApiEntry;
    tables: Set<string>;
  };

  const groupsByDataset = new Map<string, DatasetGroup>();
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      if (entry.is_initial !== 1 || !entry.date || !entry.table_name) continue;
      const datasetKey = entry.dataset || entry.table_name;
      const existing = groupsByDataset.get(datasetKey);
      if (!existing) {
        groupsByDataset.set(datasetKey, {
          datasetKey,
          date: entry.date,
          primary: entry,
          tables: new Set([entry.table_name]),
        });
      } else {
        if (entry.date > existing.date) {
          existing.date = entry.date;
          existing.primary = entry;
          existing.tables = new Set([entry.table_name]);
        } else if (entry.date === existing.date) {
          existing.tables.add(entry.table_name);
          // Prefer the table flagged for the overview matrix as the primary link.
          if (
            entry.include_in_overview_matrix === 1 &&
            existing.primary.include_in_overview_matrix !== 1
          ) {
            existing.primary = entry;
          }
        }
      }
    }
  }

  const datasetItems: DisplayNewsItem[] = Array.from(groupsByDataset.values())
    .sort((a, b) =>
      b.date !== a.date
        ? b.date.localeCompare(a.date)
        : a.datasetKey.localeCompare(b.datasetKey),
    )
    .map((g) => {
      const p = g.primary;
      const slug = p.short_label || p.table_name || "";
      const title = p.medium_label || p.table_name || g.datasetKey;
      const extraTables = g.tables.size - 1;
      const extraNote =
        extraTables > 0
          ? ` (+${extraTables} companion ${extraTables === 1 ? "table" : "tables"})`
          : "";
      return {
        key: `dataset:${g.datasetKey}`,
        date: g.date,
        title: `${title}${extraNote}`,
        href: `/full-datasets?select=${encodeURIComponent(slug)}`,
        blurb: summarizeChangelogMessage(p.message),
        badge: destinationBadge(p.destinations),
      };
    });

  // Determine the reference "latest activity" date so features and datasets
  // automatically age out relative to the newest update on this instance.
  const allDates = [
    ...FEATURE_NEWS_ITEMS.map((f) => f.date),
    ...datasetItems.map((d) => d.date),
  ].sort();
  const latestDate = allDates[allDates.length - 1] ?? "";
  const latestDay = parseIsoDay(latestDate);

  const recentFeatures: DisplayNewsItem[] = FEATURE_NEWS_ITEMS.filter((f) => {
    if (latestDay == null) return true;
    const d = parseIsoDay(f.date);
    return d == null || latestDay - d <= FEATURE_MAX_AGE_DAYS;
  })
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, MAX_FEATURE_ITEMS)
    .map((f) => ({
      key: `feature:${f.title}`,
      date: f.date,
      title: f.title,
      href: f.href,
      blurb: f.blurb,
    }));

  const newestDatasetDay =
    datasetItems.length > 0 ? parseIsoDay(datasetItems[0].date) : null;
  const recentDatasets = datasetItems
    .filter((d) => {
      if (newestDatasetDay == null) return true;
      const day = parseIsoDay(d.date);
      return day == null || newestDatasetDay - day <= DATASET_MAX_AGE_DAYS;
    })
    .slice(0, Math.max(1, MAX_DISPLAY_ITEMS - recentFeatures.length));

  const merged = [...recentFeatures, ...recentDatasets]
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, MAX_DISPLAY_ITEMS);

  const displayLatest = merged[0]?.date ?? latestDate;
  return {
    headerDate: formatMonthYear(displayLatest),
    items: merged,
  };
}
