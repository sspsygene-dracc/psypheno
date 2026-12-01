import { useEffect, useMemo, useRef, useState } from "react";
import DestinationBadge from "@/components/DestinationBadge";
import { formatTableName } from "@/lib/dataset-format";
import { useFitToViewport } from "@/lib/use-fit-to-viewport";
import { NAV_ACTIVE } from "@/lib/palette";
import styles from "./DatasetToc.module.css";

export type TocItem = {
  tableName: string;
  shortLabel?: string | null;
  mediumLabel?: string | null;
  longLabel?: string | null;
  assay?: string[] | null;
  destinations?: string[] | null;
};

type AssayGroup<T extends TocItem = TocItem> = {
  assayKey: string;
  label: string;
  items: T[];
};

export function useAssayGroups<T extends TocItem>(
  items: T[],
  assayTypeLabels: Record<string, string>,
): AssayGroup<T>[] {
  return useMemo(() => {
    const groupMap = new Map<string, T[]>();
    for (const item of items) {
      const key = item.assay?.[0] || "_other";
      if (!groupMap.has(key)) groupMap.set(key, []);
      groupMap.get(key)!.push(item);
    }

    const ordered: AssayGroup<T>[] = [];
    for (const [k, groupItems] of groupMap) {
      ordered.push({
        assayKey: k,
        label: k === "_other" ? "Other" : (assayTypeLabels[k] ?? k),
        items: groupItems,
      });
    }

    // Sort groups alphabetically, "_other" last
    ordered.sort((a, b) => {
      if (a.assayKey === "_other") return 1;
      if (b.assayKey === "_other") return -1;
      return a.label.localeCompare(b.label);
    });

    // Sort items within each group alphabetically
    for (const group of ordered) {
      group.items.sort((a, b) =>
        formatTableName(a.tableName, a.mediumLabel).localeCompare(
          formatTableName(b.tableName, b.mediumLabel),
        ),
      );
    }

    return ordered;
  }, [items, assayTypeLabels]);
}

export { type AssayGroup };

export default function DatasetToc({
  groups,
  anchorPrefix,
  title = "Datasets",
  style: extraStyle,
}: {
  groups: AssayGroup[];
  anchorPrefix: string;
  title?: string;
  style?: React.CSSProperties;
}) {
  const hasMultipleGroups = groups.length > 1;

  // Scroll-spy: highlight the TOC entry whose section is currently in
  // the viewport. Use IntersectionObserver with a rootMargin that biases
  // "active" to whatever's near the top of the viewport, so a long
  // section near the bottom doesn't keep stealing focus from the one
  // the user is actually reading.
  const [activeId, setActiveId] = useState<string | null>(null);
  // Track each section's intersection ratio so we can pick the most
  // visible one, not just the most recently changed.
  const ratios = useRef<Map<string, number>>(new Map());

  // Keep the box inside the viewport at every scroll position, not just once
  // sticky has engaged — otherwise the bottom of the list hangs below the fold
  // and `overscrollBehavior: contain` traps the wheel there.
  const navRef = useRef<HTMLElement>(null);
  useFitToViewport(navRef);

  const allTableNames = useMemo(
    () => groups.flatMap((g) => g.items.map((i) => i.tableName)),
    [groups],
  );

  useEffect(() => {
    if (allTableNames.length === 0) return;
    const elements = allTableNames
      .map((name) => document.getElementById(`${anchorPrefix}${name}`))
      .filter((el): el is HTMLElement => el !== null);
    if (elements.length === 0) return;

    const localRatios = ratios.current;
    const recompute = () => {
      let bestId: string | null = null;
      let bestRatio = 0;
      for (const [id, ratio] of localRatios) {
        if (ratio > bestRatio) {
          bestRatio = ratio;
          bestId = id;
        }
      }
      setActiveId(bestId);
    };

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = entry.target.id;
          if (entry.isIntersecting) {
            localRatios.set(id, entry.intersectionRatio);
          } else {
            localRatios.delete(id);
          }
        }
        recompute();
      },
      {
        // Top 60% of the viewport is the "active zone" — anything below
        // is treated as not yet read. The wide threshold list lets the
        // observer fire as a section gradually scrolls in/out.
        rootMargin: "0px 0px -40% 0px",
        threshold: [0, 0.1, 0.25, 0.5, 0.75, 1],
      },
    );

    for (const el of elements) observer.observe(el);
    return () => {
      observer.disconnect();
      localRatios.clear();
    };
  }, [allTableNames, anchorPrefix]);

  const scrollTo = (id: string) => {
    document
      .getElementById(id)
      ?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  return (
    <nav
      ref={navRef}
      aria-label={title}
      className={`scroll-panel ${styles.nav}`}
      style={extraStyle}
    >
      <div className={styles.title}>{title}</div>
      {groups.map((group) => (
        <div key={group.assayKey}>
          {hasMultipleGroups && (
            <div
              className={styles.groupHeading}
              style={{ color: NAV_ACTIVE.color }}
            >
              {group.label}
            </div>
          )}
          {group.items.map((item) => {
            const id = `${anchorPrefix}${item.tableName}`;
            const isActive = activeId === id;
            const btnClasses = [
              styles.tocButton,
              hasMultipleGroups ? styles.tocButtonIndented : "",
              isActive ? styles.tocButtonActive : "",
            ]
              .filter(Boolean)
              .join(" ");
            return (
              <button
                key={item.tableName}
                type="button"
                onClick={() => scrollTo(id)}
                className={btnClasses}
                style={
                  isActive
                    ? {
                        background: NAV_ACTIVE.background,
                        borderLeftColor: NAV_ACTIVE.bar,
                        color: NAV_ACTIVE.color,
                      }
                    : undefined
                }
              >
                {formatTableName(item.tableName, item.mediumLabel)}
                <DestinationBadge
                  destinations={item.destinations}
                  size="compact"
                />
              </button>
            );
          })}
        </div>
      ))}
    </nav>
  );
}
