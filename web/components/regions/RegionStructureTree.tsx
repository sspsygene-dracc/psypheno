import { useState } from "react";
import {
  BRAIN_HIERARCHY,
  type StructureNode,
} from "@/lib/regions/signal-defs";
import type { BrainView } from "@/lib/brain-regions";
import { IN_VITRO, NAV_ACTIVE, REGION_RING, SIGNIFICANT_ROW } from "@/lib/palette";
import styles from "./regions.module.css";

export type TreeNodeMeta = {
  /** Swatch background colour matching the atlas SVG. */
  fill: string;
  /** Optional dashed violet border (in-vitro datasets present in coverage mode). */
  inVitro?: boolean;
  /** Right-aligned numeric / metric readout, e.g. "9", "+0.42", "337". */
  valueText: string;
  /** True when FDR < 0.05 in signal mode (renders green significance indicator). */
  significant?: boolean;
  /** Optional tooltip text. */
  title?: string;
};

/**
 * Collapsible anatomical structure tree (Allen Brain Atlas left rail).
 * Bidirectionally synchronized with the SVG brain views on hover and click.
 */
export function RegionStructureTree({
  view,
  showBrodmannChildren,
  selectedRegionKey,
  selectedAreaKey,
  hoveredRegionKey,
  hoveredAreaKey,
  getNodeMeta,
  onHover,
  onSelect,
}: {
  view: BrainView;
  /** Show the 11 Gandal Brodmann sub-nodes under human lobes (true in signal mode). */
  showBrodmannChildren: boolean;
  selectedRegionKey: string | null;
  selectedAreaKey: string | null;
  hoveredRegionKey: string | null;
  hoveredAreaKey: string | null;
  getNodeMeta: (node: StructureNode) => TreeNodeMeta | null;
  onHover: (target: { regionKey?: string; areaKey?: string } | null) => void;
  onSelect: (target: { regionKey?: string; areaKey?: string }) => void;
}) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (id: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const renderNode = (node: StructureNode, depth: number) => {
    const visibleChildren = (node.children ?? []).filter(
      (c) => showBrodmannChildren || !c.areaKey,
    );
    const hasChildren = visibleChildren.length > 0;
    const isCollapsed = collapsed.has(node.id);
    const meta = getNodeMeta(node);
    const isSelected = node.areaKey
      ? selectedAreaKey === node.areaKey
      : !!node.regionKey && selectedRegionKey === node.regionKey && !selectedAreaKey;
    const isHovered = node.areaKey
      ? hoveredAreaKey === node.areaKey
      : !!node.regionKey && hoveredRegionKey === node.regionKey && !hoveredAreaKey;
    const clickable = !!(node.regionKey || node.areaKey);

    return (
      <li key={node.id} className={styles.treeItem}>
        <div
          className={styles.treeRow}
          style={{
            paddingLeft: 6 + depth * 12,
            background: isSelected
              ? NAV_ACTIVE.background
              : isHovered
                ? "#f3f4f6"
                : undefined,
            borderLeft: isSelected
              ? `3px solid ${REGION_RING.selected}`
              : "3px solid transparent",
          }}
          onMouseEnter={() =>
            clickable && onHover({ regionKey: node.regionKey, areaKey: node.areaKey })
          }
          onMouseLeave={() => onHover(null)}
        >
          {hasChildren ? (
            <button
              type="button"
              className={styles.treeCaretBtn}
              aria-label={isCollapsed ? `Expand ${node.label}` : `Collapse ${node.label}`}
              aria-expanded={!isCollapsed}
              onClick={() => toggle(node.id)}
            >
              {isCollapsed ? "▸" : "▾"}
            </button>
          ) : (
            <span className={styles.treeCaretSpacer} aria-hidden="true" />
          )}

          {clickable ? (
            <button
              type="button"
              data-tree-node={node.areaKey ?? node.regionKey}
              aria-pressed={isSelected}
              title={meta?.title ?? node.label}
              className={styles.treeLabelBtn}
              onClick={() =>
                onSelect({ regionKey: node.regionKey, areaKey: node.areaKey })
              }
            >
              {meta && (
                <span
                  aria-hidden="true"
                  className={styles.treeSwatch}
                  style={{
                    background: meta.fill,
                    border: meta.inVitro
                      ? `1.5px dashed ${IN_VITRO.stroke}`
                      : meta.significant
                        ? `1.5px solid ${SIGNIFICANT_ROW.accent}`
                        : "1px solid #cbd5e1",
                  }}
                />
              )}
              <span className={styles.treeLabelText}>{node.label}</span>
              {meta && (
                <span className={styles.treeValue}>
                  {meta.valueText}
                  {meta.significant && (
                    <span
                      title="FDR < 0.05"
                      style={{ color: SIGNIFICANT_ROW.accent, marginLeft: 2, fontWeight: 700 }}
                    >
                      *
                    </span>
                  )}
                </span>
              )}
            </button>
          ) : (
            <span className={styles.treeGroupLabel}>{node.label}</span>
          )}
        </div>
        {hasChildren && !isCollapsed && (
          <ul className={styles.treeList}>
            {visibleChildren.map((c) => renderNode(c, depth + 1))}
          </ul>
        )}
      </li>
    );
  };

  return (
    <nav
      aria-label="Anatomical structure hierarchy"
      className={styles.treeCard}
    >
      <div className={styles.treeHeader}>
        <h2 className={styles.treeTitle}>Structures</h2>
        <span className={styles.treeHint}>Hover or click</span>
      </div>
      <ul className={styles.treeList}>
        {BRAIN_HIERARCHY[view].map((root) => renderNode(root, 0))}
      </ul>
    </nav>
  );
}
