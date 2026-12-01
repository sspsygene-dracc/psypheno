import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/router";
import PageLayout from "@/components/PageLayout";
import { datasetHref, datasetLabel } from "@/lib/dataset-format";
import { formatAuthors } from "@/lib/format-authors";
import { ERROR_TEXT, PRIMARY_BUTTON, STATUS } from "@/lib/palette";
import styles from "./dataset-changelog.module.css";

type ChangelogEntry = {
  date: string | null;
  message: string | null;
  table_name: string;
  // 1 when the entry is part of the table's addition (dated on its first
  // changelog date), 0 for a later update (#243).
  is_initial: number;
  dataset: string | null;
  short_label: string | null;
  medium_label: string | null;
  long_label: string | null;
  description: string | null;
  organism: string | null;
  source: string | null;
  publication_title: string | null;
  publication_first_author: string | null;
  publication_last_author: string | null;
  publication_author_count: number | null;
  publication_year: number | null;
  publication_journal: string | null;
  publication_doi: string | null;
};

function formatDate(dateStr: string | null): string {
  if (!dateStr) return "Unknown";
  const date = new Date(dateStr + "T00:00:00");
  return date.toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

type View = "all" | "new" | "updates";

const VIEWS: { key: View; label: string }[] = [
  { key: "all", label: "All changes" },
  { key: "new", label: "New datasets" },
  { key: "updates", label: "Updates" },
];

const DESCRIPTIONS: Record<View, string> = {
  all: "History of additions and updates to the SSPsyGene dataset collection",
  new: "Datasets in the order they were added, newest first — one row per paper and date added",
  updates: "Changes to datasets after they were first added",
};

function parseView(raw: unknown): View {
  return raw === "new" || raw === "updates" ? raw : "all";
}

// One "New datasets" row: the tables of one paper that were added on one date.
// A paper that gains a table later shows up again on that later date.
type Addition = {
  date: string | null;
  tables: ChangelogEntry[];
  paper: ChangelogEntry;
};

function groupAdditions(entries: ChangelogEntry[]): Addition[] {
  const byKey = new Map<string, Addition>();
  for (const e of entries) {
    if (!e.is_initial) continue;
    const paperKey = e.publication_doi ?? e.dataset ?? e.table_name;
    const key = `${paperKey}|${e.date}`;
    const addition = byKey.get(key) ?? { date: e.date, tables: [], paper: e };
    // A table's addition can span several same-day entries; list it once.
    if (!addition.tables.some((t) => t.table_name === e.table_name)) {
      addition.tables.push(e);
    }
    byKey.set(key, addition);
  }
  // Entries arrive newest first, and Map keeps insertion order.
  return [...byKey.values()];
}

export default function DatasetChangelog() {
  const router = useRouter();
  const view = parseView(router.query.view);
  const setView = (next: View) => {
    router.replace(
      { pathname: router.pathname, query: next === "all" ? {} : { view: next } },
      undefined,
      { shallow: true },
    );
  };
  const [entries, setEntries] = useState<ChangelogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    const fetchEntries = async () => {
      try {
        const res = await fetch("/api/dataset-changelog");
        if (!res.ok) throw new Error(`Failed: ${res.status}`);
        const data = await res.json();
        setEntries(data.entries);
      } catch (e: unknown) {
        setError(e instanceof Error ? e.message : "Failed to load changelog");
      } finally {
        setLoading(false);
      }
    };
    fetchEntries();
  }, []);

  const shownEntries = useMemo(
    () =>
      view === "updates" ? entries.filter((e) => !e.is_initial) : entries,
    [entries, view],
  );
  const additions = useMemo(() => groupAdditions(entries), [entries]);

  return (
    <PageLayout
      title="Dataset Changelog — SSPsyGene"
      mainStyle={{ padding: "32px 16px" }}
    >
      <h1 className={styles.title}>Dataset Changelog</h1>
      <p className={styles.subtitle}>{DESCRIPTIONS[view]}</p>
      <div
        role="tablist"
        aria-label="Changelog view"
        className={styles.tablist}
      >
        {VIEWS.map((v, idx) => {
          const active = v.key === view;
          return (
            <button
              key={v.key}
              id={`changelog-tab-${v.key}`}
              ref={(el) => {
                tabRefs.current[idx] = el;
              }}
              type="button"
              role="tab"
              aria-selected={active}
              aria-controls="changelog-tabpanel"
              tabIndex={active ? 0 : -1}
              onClick={() => setView(v.key)}
              onKeyDown={(e) => {
                let nextIdx: number | null = null;
                if (e.key === "ArrowRight") {
                  nextIdx = (idx + 1) % VIEWS.length;
                } else if (e.key === "ArrowLeft") {
                  nextIdx = (idx - 1 + VIEWS.length) % VIEWS.length;
                } else if (e.key === "Home") {
                  nextIdx = 0;
                } else if (e.key === "End") {
                  nextIdx = VIEWS.length - 1;
                }
                if (nextIdx !== null) {
                  e.preventDefault();
                  setView(VIEWS[nextIdx].key);
                  tabRefs.current[nextIdx]?.focus();
                }
              }}
              className={styles.tabBtn}
              style={
                active
                  ? {
                      borderColor: PRIMARY_BUTTON.border,
                      background: PRIMARY_BUTTON.background,
                      color: PRIMARY_BUTTON.color,
                    }
                  : undefined
              }
            >
              {v.label}
            </button>
          );
        })}
      </div>

      <div
        id="changelog-tabpanel"
        role="tabpanel"
        aria-labelledby={`changelog-tab-${view}`}
      >
        {loading && (
          <div className={styles.statusMsg}>Loading changelog...</div>
        )}

        {error && (
          <div
            style={{ color: ERROR_TEXT, textAlign: "center", marginTop: 32 }}
          >
            {error}
          </div>
        )}

        {!loading && !error && view === "new" && (
          <AdditionsTable additions={additions} />
        )}

        {!loading && !error && view !== "new" && (
          <div className={styles.tableCard}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th className={styles.th}>Date</th>
                  <th className={styles.th}>Table</th>
                  <th className={styles.th}>Change</th>
                  <th className={styles.th}>Organism</th>
                  <th className={styles.th}>Publication</th>
                </tr>
              </thead>
              <tbody>
                {shownEntries.map((entry, idx) => {
                  return (
                    <tr
                      key={`${entry.table_name}-${entry.date}-${idx}`}
                      className={styles.tableRow}
                    >
                      <td className={`${styles.td} ${styles.dateCell}`}>
                        {formatDate(entry.date)}
                      </td>
                      <td className={styles.td}>
                        <Link
                          href={datasetHref(entry)}
                          className={styles.datasetLink}
                        >
                          {datasetLabel(entry)}
                        </Link>
                        {entry.long_label && (
                          <div className={styles.longLabel}>
                            {entry.long_label}
                          </div>
                        )}
                      </td>
                      <td
                        className={styles.td}
                        style={{ fontSize: 13, color: "#4b5563" }}
                      >
                        {view === "all" && entry.is_initial ? (
                          <span
                            className={styles.newChip}
                            style={STATUS.isNew}
                            title="Status: new dataset"
                          >
                            New
                          </span>
                        ) : null}
                        {entry.message ?? "—"}
                      </td>
                      <td
                        className={styles.td}
                        style={{
                          fontSize: 13,
                          color: "#4b5563",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {entry.organism ?? "—"}
                      </td>
                      <td
                        className={styles.td}
                        style={{ fontSize: 13, color: "#4b5563" }}
                      >
                        <PublicationCell entry={entry} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </PageLayout>
  );
}

function PublicationCell({ entry }: { entry: ChangelogEntry }) {
  const authorText = formatAuthors(
    entry.publication_first_author,
    entry.publication_last_author,
    entry.publication_author_count,
  );
  const citation = (
    <>
      {authorText}
      {entry.publication_year ? ` (${entry.publication_year})` : ""}
      {entry.publication_journal ? `, ${entry.publication_journal}` : ""}
    </>
  );
  return (
    <>
      {entry.publication_doi ? (
        <a
          href={`https://doi.org/${entry.publication_doi}`}
          target="_blank"
          rel="noopener noreferrer"
          className={styles.doiLink}
        >
          {citation}
        </a>
      ) : (
        citation
      )}
      {entry.publication_doi && (
        <div style={{ fontSize: 12, color: "#6b7280", marginTop: 2 }}>
          DOI: {entry.publication_doi}
        </div>
      )}
    </>
  );
}

function AdditionsTable({ additions }: { additions: Addition[] }) {
  if (additions.length === 0) {
    return (
      <div className={styles.statusMsg}>
        No datasets have a changelog entry yet.
      </div>
    );
  }
  return (
    <div className={styles.tableCard}>
      <table className={styles.table}>
        <thead>
          <tr>
            <th className={styles.th}>Added</th>
            <th className={styles.th} style={{ width: "40%" }}>
              Paper
            </th>
            <th className={styles.th} style={{ width: "36%" }}>
              Tables
            </th>
            <th className={styles.th}>Organism</th>
          </tr>
        </thead>
        <tbody>
          {additions.map((a) => (
            <tr
              key={`${a.paper.publication_doi ?? a.paper.table_name}-${a.date}`}
            >
              <td className={`${styles.td} ${styles.dateCell}`}>
                {formatDate(a.date)}
              </td>
              <td
                className={styles.td}
                style={{ fontSize: 13, color: "#4b5563" }}
              >
                {a.paper.publication_title && (
                  <div
                    style={{
                      color: "#1f2937",
                      fontWeight: 500,
                      marginBottom: 2,
                    }}
                  >
                    {a.paper.publication_doi ? (
                      <Link
                        href={`/publications#pub-${encodeURIComponent(
                          a.paper.publication_doi,
                        )}`}
                        className={styles.pubLink}
                      >
                        {a.paper.publication_title}
                      </Link>
                    ) : (
                      a.paper.publication_title
                    )}
                  </div>
                )}
                <PublicationCell entry={a.paper} />
              </td>
              <td className={styles.td}>
                {a.tables.map((t) => (
                  <div key={t.table_name} style={{ marginBottom: 4 }}>
                    <Link
                      href={datasetHref(t)}
                      className={styles.datasetLink}
                    >
                      {datasetLabel(t)}
                    </Link>
                  </div>
                ))}
              </td>
              <td
                className={styles.td}
                style={{
                  fontSize: 13,
                  color: "#4b5563",
                }}
              >
                {[...new Set(a.tables.map((t) => t.organism ?? "—"))].join(", ")}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
