import { useMemo, useState } from "react";
import { HIGHLIGHT } from "@/lib/palette";

/**
 * Collapsed author lines show the first N authors, an ellipsis, then the last
 * author — first and last carry the most signal on a paper, and the middle of
 * a 200-author consortium list carries almost none.
 */
const AUTHOR_LINE_HEAD_COUNT = 3;

const AUTHOR_LINK_BUTTON_STYLE: React.CSSProperties = {
  background: "transparent",
  border: "none",
  // Kept a step lighter than the author names themselves — it's an affordance,
  // not part of the citation.
  color: "#4b5563",
  cursor: "pointer",
  padding: 0,
  fontSize: 13,
  textDecoration: "underline",
};

export default function AuthorListLine({
  authors,
  query,
}: {
  authors: string[];
  /** Lowercased, trimmed author search, or "" when the facet is empty. */
  query: string;
}) {
  const matched = useMemo(
    () =>
      query
        ? authors.map((a) => a.toLowerCase().includes(query))
        : authors.map(() => false),
    [authors, query],
  );
  // Collapsing only pays off once it actually hides someone: head + last is
  // AUTHOR_LINE_HEAD_COUNT + 1 names, so shorter lists render in full.
  const overflow = authors.length > AUTHOR_LINE_HEAD_COUNT + 1;
  const isCollapsedVisible = (i: number) =>
    i < AUTHOR_LINE_HEAD_COUNT || i === authors.length - 1;
  // A matching author hidden behind the ellipsis is exactly the case the user
  // can't see — auto-expand so the reason this paper matched is on screen.
  const autoExpand =
    overflow && matched.some((m, i) => m && !isCollapsedVisible(i));
  // Re-derive on every query/autoExpand change, so clearing the search
  // re-collapses and a manual "show fewer" doesn't stick across searches.
  const resetKey = `${query}\0${autoExpand}`;
  const [prevResetKey, setPrevResetKey] = useState(resetKey);
  const [expanded, setExpanded] = useState(autoExpand);
  if (prevResetKey !== resetKey) {
    setPrevResetKey(resetKey);
    setExpanded(autoExpand);
  }

  const collapsed = overflow && !expanded;
  const hidden = collapsed ? authors.length - AUTHOR_LINE_HEAD_COUNT - 1 : 0;
  const visibleIdx = collapsed
    ? authors.map((_, i) => i).filter(isCollapsedVisible)
    : authors.map((_, i) => i);

  return (
    <div
      style={{
        marginTop: 3,
        fontSize: 13,
        color: "#374151",
        lineHeight: 1.5,
      }}
    >
      {visibleIdx.map((idx, pos) => (
        <span key={idx}>
          {pos > 0 && ", "}
          {/* The gap between the head block and the trailing last author. */}
          {collapsed && pos === AUTHOR_LINE_HEAD_COUNT && "…, "}
          {matched[idx] ? (
            <mark
              style={{
                background: HIGHLIGHT.background,
                color: HIGHLIGHT.color,
                fontWeight: 600,
                borderRadius: 3,
                padding: "0 2px",
              }}
            >
              {authors[idx]}
            </mark>
          ) : (
            authors[idx]
          )}
        </span>
      ))}
      {hidden > 0 && (
        <>
          {" "}
          <button
            type="button"
            onClick={() => setExpanded(true)}
            style={AUTHOR_LINK_BUTTON_STYLE}
          >
            ({hidden} more)
          </button>
        </>
      )}
      {expanded && overflow && (
        <>
          {" · "}
          <button
            type="button"
            onClick={() => setExpanded(false)}
            style={AUTHOR_LINK_BUTTON_STYLE}
          >
            show fewer
          </button>
        </>
      )}
    </div>
  );
}
