import Link from "next/link";
import { PanelSection, UberonLink, linkStyle } from "@/components/regions/RegionPanel";
import { GANDAL_AREAS } from "@/lib/regions/signal-defs";
import {
  SOURCES,
  findRegion,
  isInVitroSource,
  type SourceKey,
} from "@/lib/brain-regions";
import { DIRECTION, IN_VITRO, LINK, SIGNIFICANT_ROW, TAG } from "@/lib/palette";
import type {
  PairClassHit,
  RegionSignalResponse,
  ShiClassSignal,
  StudyRegionEffect,
} from "@/pages/api/region-signal";
import styles from "./regions.module.css";

export type SignalQueryRole = "none" | "perturbed" | "target" | "pair";
export type EffectsMetric = "frac_sig" | "direction";

export type RegionEffectSummary = {
  regionKey: string;
  k: number;
  n: number;
  nUp: number;
  nDown: number;
  /** (nUp - nDown) / (nUp + nDown) in [-1, 1], or null if no directional sig hits. */
  directionScore: number | null;
  studies: StudyRegionEffect[];
};

const SOURCE_LABEL_MAP: ReadonlyMap<SourceKey, string> = new Map(
  SOURCES.map((s) => [s.key, s.label]),
);

function fmtEffect(v: number | null): string {
  if (v === null) return "—";
  return `${v > 0 ? "+" : ""}${v.toFixed(2)}`;
}

function fmtStat(v: number | null): string {
  if (v === null) return "—";
  if (v < 0.0001) return v.toExponential(1);
  return v.toFixed(4);
}

function DirectionTag({ dir }: { dir: "up" | "down" | "mixed" | null }) {
  if (!dir) return null;
  if (dir === "up") {
    return (
      <span style={{ color: DIRECTION.up, fontWeight: 700 }}>↑ up</span>
    );
  }
  if (dir === "down") {
    return (
      <span style={{ color: DIRECTION.down, fontWeight: 700 }}>↓ down</span>
    );
  }
  return <span style={{ color: "#4b5563", fontWeight: 600 }}>↕ mixed</span>;
}

function ShiClassCard({
  cls,
  pertGeneSymbol,
}: {
  cls: ShiClassSignal;
  pertGeneSymbol: string;
}) {
  return (
    <div className={styles.signalClassCard}>
      <div className={styles.signalClassHead}>
        <span className={styles.signalClassName}>{cls.cellType}</span>
        <span className={styles.signalClassCount}>
          <strong>{cls.nDegs.toLocaleString()}</strong> DEGs
        </span>
      </div>
      <div className={styles.signalClassSub}>
        <span style={{ color: DIRECTION.up }}>{cls.nUp} up</span>
        {" · "}
        <span style={{ color: DIRECTION.down }}>{cls.nDown} down</span>
        {cls.minFdr !== null && <> · min FDR {fmtStat(cls.minFdr)}</>}
      </div>
      <div className={styles.signalClassNote}>{cls.note}</div>
      {cls.topDegs.length > 0 && (
        <div className={styles.topDegChips}>
          {cls.topDegs.map((deg) => {
            const up = (deg.log2fc ?? 0) >= 0;
            return (
              <Link
                key={deg.gene}
                href={`/?perturbed=${encodeURIComponent(pertGeneSymbol)}&target=${encodeURIComponent(deg.gene)}`}
                className={styles.topDegChip}
                title={`Pair search: ${pertGeneSymbol} → ${deg.gene} (log2FC ${fmtEffect(deg.log2fc)}, FDR ${fmtStat(deg.fdr)})`}
              >
                <span className={styles.topDegName}>{deg.gene}</span>
                <span
                  style={{
                    color: up ? DIRECTION.up : DIRECTION.down,
                    fontWeight: 600,
                  }}
                >
                  {deg.log2fc !== null ? fmtEffect(deg.log2fc) : ""}
                </span>
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}

function PairHitCard({ hit }: { hit: PairClassHit }) {
  const up = (hit.log2fc ?? 0) >= 0;
  const sig = hit.fdr !== null && hit.fdr < 0.05;
  return (
    <div className={styles.signalClassCard}>
      <div className={styles.signalClassHead}>
        <span className={styles.signalClassName}>{hit.cellType}</span>
        <span
          style={{
            color:
              hit.log2fc === null ? undefined : up ? DIRECTION.up : DIRECTION.down,
            fontWeight: 700,
            fontSize: 12,
          }}
        >
          log2FC {fmtEffect(hit.log2fc)}
        </span>
      </div>
      <div className={styles.signalClassSub}>
        <span
          style={
            sig ? { color: SIGNIFICANT_ROW.accent, fontWeight: 700 } : undefined
          }
        >
          FDR {fmtStat(hit.fdr)}
          {sig ? " *" : ""}
        </span>
        {hit.pval !== null && <> · p = {fmtStat(hit.pval)}</>}
      </div>
      <div className={styles.signalClassNote}>{hit.note}</div>
    </div>
  );
}

function StudyEffectCard({
  study,
  signal,
  signalRole,
  regionKey,
  selectedAreaKey,
}: {
  study: StudyRegionEffect;
  signal: RegionSignalResponse;
  signalRole: SignalQueryRole;
  regionKey: string;
  selectedAreaKey: string | null;
}) {
  const sourceLabel = SOURCE_LABEL_MAP.get(study.source) ?? study.source;
  const inVitro = isInVitroSource(study.source);
  const pSearch =
    signal.perturbedGene?.humanSymbol ?? signal.perturbedGene?.symbol ?? "";

  // Optional expandable Brodmann breakdown inside Gandal 2022 bulk row
  const gandalAreas =
    study.tableName === "gandal_2022_bulk_de_per_region"
      ? GANDAL_AREAS.filter((a) => a.lobeKey === regionKey)
      : [];
  const gandalStatByKey = new Map(signal.human.areas.map((a) => [a.key, a]));

  // Optional expandable single-cell table inside Gandal 2022 single-cell row
  const gandalScHits =
    study.tableName === "gandal_2022_singlecell_de"
      ? signal.human.singleCell.hits.filter((h) => h.lobeKey === regionKey)
      : [];

  // Optional expandable Shi 2026 cell-class detail inside Shi 2026 row
  const shiPertClasses =
    study.tableName === "shi_2026_deseq2" && signalRole === "perturbed"
      ? regionKey === "brain"
        ? signal.mouse.multiRegionClasses
        : (signal.mouse.regions[regionKey]?.classes ?? [])
      : [];
  const shiPairClasses =
    study.tableName === "shi_2026_deseq2" && signalRole === "pair" && signal.pair
      ? regionKey === "brain"
        ? signal.pair.multiRegionClasses
        : (signal.pair.regions[regionKey]?.classes ?? [])
      : [];

  return (
    <div
      className={styles.studyCard}
      style={
        study.significant
          ? { borderLeft: `3px solid ${SIGNIFICANT_ROW.accent}` }
          : undefined
      }
      data-study-card={study.tableName}
    >
      <div className={styles.studyCardHeader}>
        <Link
          href={`/full-datasets?select=${encodeURIComponent(study.tableName)}`}
          className={styles.studyCardTitle}
        >
          {study.label}
        </Link>
        <span className={styles.studyBadges}>
          <span
            className={styles.studyBadge}
            style={
              inVitro
                ? IN_VITRO.pill
                : {
                    color: TAG.modelSystem.color,
                    background: TAG.modelSystem.background,
                  }
            }
          >
            {sourceLabel}
          </span>
          <span
            className={styles.studyBadge}
            style={
              study.significant
                ? {
                    color: SIGNIFICANT_ROW.accent,
                    background: SIGNIFICANT_ROW.background,
                  }
                : { color: "#4b5563", background: "#f3f4f6" }
            }
          >
            {study.significant ? `Sig (${study.sigRule})` : "Not sig"}
          </span>
        </span>
      </div>

      <div className={styles.studyMetaRow}>
        <span>
          <strong>{study.nSigRows.toLocaleString()}</strong> /{" "}
          {study.nRows.toLocaleString()} sig row{study.nRows === 1 ? "" : "s"}
        </span>
        {study.bestFdr !== null && <span>best FDR {fmtStat(study.bestFdr)}</span>}
        {study.bestFdr === null && study.bestPval !== null && (
          <span>best p {fmtStat(study.bestPval)}</span>
        )}
        {study.bestEffect !== null && (
          <span>effect {fmtEffect(study.bestEffect)}</span>
        )}
        <DirectionTag dir={study.direction} />
      </div>

      {study.note && <div className={styles.signalClassNote}>{study.note}</div>}

      {gandalAreas.length > 0 && (
        <details className={styles.studyDetails} open={Boolean(selectedAreaKey)}>
          <summary className={styles.studyDetailsSummary}>
            Brodmann area breakdown ({gandalAreas.length} areas, ASD &amp; dup15q)
          </summary>
          <div className={styles.signalClassList} style={{ marginTop: 6 }}>
            {gandalAreas.map((area) => {
              const st = gandalStatByKey.get(area.key);
              const asdSig =
                st?.asd.fdr !== null &&
                st?.asd.fdr !== undefined &&
                st.asd.fdr < 0.05;
              const dupSig =
                st?.dup15q.fdr !== null &&
                st?.dup15q.fdr !== undefined &&
                st.dup15q.fdr < 0.05;
              return (
                <div
                  key={area.key}
                  className={styles.signalClassCard}
                  style={
                    selectedAreaKey === area.key
                      ? { borderColor: LINK.color, background: "#f8fafc" }
                      : undefined
                  }
                >
                  <div className={styles.signalClassName}>{area.label}</div>
                  <div className={styles.areaStatPair}>
                    <span>
                      <strong>ASD:</strong> log2FC {fmtEffect(st?.asd.log2fc ?? null)}{" "}
                      ·{" "}
                      <span
                        style={
                          asdSig
                            ? { color: SIGNIFICANT_ROW.accent, fontWeight: 700 }
                            : undefined
                        }
                      >
                        FDR {fmtStat(st?.asd.fdr ?? null)}
                        {asdSig ? " *" : ""}
                      </span>
                    </span>
                    <span>
                      <strong>dup15q:</strong> log2FC{" "}
                      {fmtEffect(st?.dup15q.log2fc ?? null)} ·{" "}
                      <span
                        style={
                          dupSig
                            ? { color: SIGNIFICANT_ROW.accent, fontWeight: 700 }
                            : undefined
                        }
                      >
                        FDR {fmtStat(st?.dup15q.fdr ?? null)}
                        {dupSig ? " *" : ""}
                      </span>
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </details>
      )}

      {gandalScHits.length > 0 && (
        <details className={styles.studyDetails}>
          <summary className={styles.studyDetailsSummary}>
            Single-nucleus cell types ({gandalScHits.length} hits, FDR &lt; 0.01)
          </summary>
          <div className={styles.scTableWrap} style={{ marginTop: 6 }}>
            <table className={styles.scTable}>
              <thead>
                <tr>
                  <th>Cell type</th>
                  <th>log2FC</th>
                  <th>FDR</th>
                </tr>
              </thead>
              <tbody>
                {gandalScHits.map((h, i) => (
                  <tr key={`${h.region}-${h.cellType}-${i}`}>
                    <td>{h.cellType}</td>
                    <td
                      style={{
                        color:
                          (h.log2fc ?? 0) >= 0 ? DIRECTION.up : DIRECTION.down,
                        fontWeight: 600,
                      }}
                    >
                      {fmtEffect(h.log2fc)}
                    </td>
                    <td>{fmtStat(h.fdr)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}

      {shiPertClasses.length > 0 && (
        <details className={styles.studyDetails}>
          <summary className={styles.studyDetailsSummary}>
            Shi 2026 cell classes ({shiPertClasses.length}) &amp; top DEGs
          </summary>
          <div className={styles.signalClassList} style={{ marginTop: 6 }}>
            {shiPertClasses.map((cls) => (
              <ShiClassCard
                key={cls.cellType}
                cls={cls}
                pertGeneSymbol={pSearch}
              />
            ))}
          </div>
        </details>
      )}

      {shiPairClasses.length > 0 && (
        <details className={styles.studyDetails} open>
          <summary className={styles.studyDetailsSummary}>
            Shi 2026 cell-class pair hits ({shiPairClasses.length})
          </summary>
          <div className={styles.signalClassList} style={{ marginTop: 6 }}>
            {shiPairClasses.map((hit) => (
              <PairHitCard key={hit.cellType} hit={hit} />
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

export function SignalInspectorPanel({
  signalRole,
  perturbedQuery,
  targetQuery,
  signal,
  metric,
  regionEffects,
  filteredStudies,
  selectedRegionKey,
  selectedAreaKey,
  excludedCount,
  onSelectRegion,
  onClose,
}: {
  signalRole: SignalQueryRole;
  perturbedQuery: string | null;
  targetQuery: string | null;
  signal: RegionSignalResponse | null;
  metric: EffectsMetric;
  regionEffects: ReadonlyMap<string, RegionEffectSummary>;
  filteredStudies: readonly StudyRegionEffect[];
  selectedRegionKey: string | null;
  selectedAreaKey: string | null;
  excludedCount: number;
  onSelectRegion: (key: string) => void;
  onClose: () => void;
}) {
  // ── Empty or single-gene state: Effects across studies requires a pair ─
  if (signalRole !== "pair" || !signal || !signal.found) {
    const missingHint =
      perturbedQuery && !targetQuery ? (
        <>
          You entered perturbed gene <strong>{perturbedQuery}</strong> — add a{" "}
          <strong>Measured (target) gene</strong> above to compare its effect
          across studies, or switch to <strong>Dataset coverage</strong> to see
          all datasets that perturbed {perturbedQuery}.
        </>
      ) : !perturbedQuery && targetQuery ? (
        <>
          You entered measured gene <strong>{targetQuery}</strong> — add a{" "}
          <strong>Perturbed gene</strong> above to compare a perturbation →
          readout pair across studies, or switch to{" "}
          <strong>Dataset coverage</strong> to see all datasets that measured{" "}
          {targetQuery}.
        </>
      ) : (
        <>
          Enter both a <strong>Perturbed gene</strong> and a{" "}
          <strong>Measured (target) gene</strong> above (or pick a pair from{" "}
          <strong>Try</strong>) to see which brain regions show significant
          effects for that pair across all SSPsyGene studies — using the same{" "}
          <strong>k / n</strong> pooling logic as the Cross-Modality
          Matrix&rsquo;s <em>By readout across studies</em> view.
        </>
      );

    return (
      <div className={styles.introBox} data-signal-panel="empty">
        <h2 className={styles.introHeading}>Effects across studies</h2>
        <p className={styles.introPara}>{missingHint}</p>
        <div className={styles.explainerCard}>
          <div className={styles.explainerHeading}>How colours are computed</div>
          <ul className={styles.compactList}>
            <li>
              <strong>Studies significant (k / n):</strong> for a{" "}
              <em>Perturbed → Measured</em> gene pair, <em>k</em> is the number
              of studies in that region reporting a significant hit (
              <code>FDR &lt; 0.05</code>, or nominal <code>p &lt; 0.05</code>{" "}
              when no FDR is published) out of <em>n</em> studies that tested
              that pair there. Shaded on the Cross-Modality Matrix&rsquo;s
              light-to-dark purple ramp; regions with 0 significant hits or no
              testing remain neutral grey.
            </li>
            <li>
              <strong>Direction agreement (up / down):</strong> blue/red scale
              showing whether significant studies agree on downregulation
              (blue), upregulation (red), or mixed directions for that target
              gene.
            </li>
            <li>
              <strong>No false regional smearing:</strong> studies tagged only
              as whole cortex, forebrain, or whole brain (including in-vitro
              organoids and iPSC neurons) are scored in the broader-region cards
              below rather than inflating individual cortical lobes.
            </li>
          </ul>
        </div>
        <p className={styles.introFootnote}>
          <strong>Not shown on this map:</strong> datasets without a
          brain-region assignment — such as whole-organism behavioural screens,
          non-brain cell lines, and curated gene lists ({excludedCount} currently
          in the portal).{" "}
          <Link href="/full-datasets" style={linkStyle}>
            Browse all datasets →
          </Link>
        </p>
      </div>
    );
  }

  const pSearch =
    signal.perturbedGene?.humanSymbol ?? signal.perturbedGene?.symbol ?? null;
  const tSearch =
    signal.targetGene?.humanSymbol ??
    signal.targetGene?.symbol ??
    (!pSearch ? (signal.gene?.humanSymbol ?? signal.gene?.symbol ?? null) : null);

  const geneSearchParams = new URLSearchParams();
  if (pSearch) geneSearchParams.set("perturbed", pSearch);
  if (tSearch) geneSearchParams.set("target", tSearch);
  const geneSearchHref = `/?${geneSearchParams.toString()}`;

  const queryDisplay =
    pSearch && tSearch
      ? `${pSearch} → ${tSearch}`
      : pSearch
        ? `${pSearch} → All`
        : `All → ${tSearch ?? signal.query}`;

  // ── Overview when no specific region / coarse bucket is selected ───────
  const regionDef = selectedRegionKey
    ? findRegion("human", selectedRegionKey)
    : null;

  if (!regionDef) {
    // Unique studies tested vs significant across all active sources
    const uniqueTables = new Map<string, boolean>();
    for (const s of filteredStudies) {
      uniqueTables.set(
        s.tableName,
        Boolean(uniqueTables.get(s.tableName)) || s.significant,
      );
    }
    const nUniqueStudies = uniqueTables.size;
    const kUniqueSig = Array.from(uniqueTables.values()).filter(Boolean).length;

    const rankedRegions = Array.from(regionEffects.values())
      .filter((r) => r.n > 0)
      .sort((a, b) => b.k - a.k || b.n - a.n || a.regionKey.localeCompare(b.regionKey));

    return (
      <div className={styles.introBox} data-signal-panel="overview">
        <h2 className={styles.introHeading}>
          {queryDisplay} · Effects across studies
        </h2>
        {nUniqueStudies > 0 ? (
          <p className={styles.introPara}>
            <strong>{kUniqueSig}</strong> of <strong>{nUniqueStudies}</strong>{" "}
            matching brain-tagged{" "}
            {nUniqueStudies === 1 ? "study reports" : "studies report"} a
            significant effect across the active sources. Click any brain
            structure, broader-region card, or row below to inspect the
            contributing studies.
          </p>
        ) : (
          <p className={styles.introPara}>
            No brain-tagged datasets with statistical readouts matched{" "}
            <strong>{queryDisplay}</strong> under the active source filters.
          </p>
        )}

        <div className={styles.explainerCard}>
          <div className={styles.explainerHeading}>How colours are computed</div>
          {metric === "direction" ? (
            <p className={styles.explainerText}>
              Each region and broader-region card is shaded by{" "}
              <strong>direction agreement</strong> among studies with a
              significant hit: <code>(up − down) / (up + down)</code> (blue = all
              down, red = all up, grey = mixed or no significant hits).
            </p>
          ) : (
            <p className={styles.explainerText}>
              Each region and broader-region card is shaded (light to dark
              purple) by <strong>k / n</strong> — the share of studies testing{" "}
              <strong>{queryDisplay}</strong> in that region that found a
              significant effect (<code>FDR &lt; 0.05</code>, or nominal{" "}
              <code>p &lt; 0.05</code> if no FDR is published). Neutral grey
              marks untested structures or 0 significant hits.
            </p>
          )}
        </div>

        {rankedRegions.length > 0 && (
          <PanelSection title="Regions & broader buckets with data">
            <div className={styles.regionSummaryList}>
              {rankedRegions.map((reg) => {
                const def = findRegion("human", reg.regionKey);
                const label = def?.label ?? reg.regionKey;
                const dir: "up" | "down" | "mixed" | null =
                  reg.nUp > 0 && reg.nDown > 0
                    ? "mixed"
                    : reg.nUp > 0
                      ? "up"
                      : reg.nDown > 0
                        ? "down"
                        : null;
                return (
                  <button
                    key={reg.regionKey}
                    type="button"
                    className={styles.regionSummaryBtn}
                    onClick={() => onSelectRegion(reg.regionKey)}
                  >
                    <span style={{ fontWeight: reg.k > 0 ? 700 : 500 }}>
                      {label}
                    </span>
                    <span style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
                      <DirectionTag dir={dir} />
                      <span
                        style={{
                          fontFamily:
                            "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
                          color:
                            reg.k > 0 ? SIGNIFICANT_ROW.accent : "#6b7280",
                          fontWeight: 700,
                        }}
                      >
                        {reg.k}/{reg.n} sig
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </PanelSection>
        )}

        <p className={styles.introPara} style={{ marginTop: 10 }}>
          <Link href={geneSearchHref} style={linkStyle}>
            → Show raw data tables for {queryDisplay}
          </Link>
        </p>

        <p className={styles.introFootnote}>
          <strong>Not shown on this map:</strong> datasets without a
          brain-region assignment ({excludedCount} currently in the portal).{" "}
          <Link href="/full-datasets" style={linkStyle}>
            Browse all datasets →
          </Link>
        </p>
      </div>
    );
  }

  // ── Selected region / coarse bucket: study-by-study breakdown ──────────
  const summary = regionEffects.get(regionDef.key);
  const regionStudies = [...(summary?.studies ?? [])].sort((a, b) => {
    if (a.significant !== b.significant) return a.significant ? -1 : 1;
    const sa = a.bestFdr ?? a.bestPval ?? 1;
    const sb = b.bestFdr ?? b.bestPval ?? 1;
    return sa - sb || a.label.localeCompare(b.label);
  });

  return (
    <div data-signal-panel={regionDef.key}>
      <div className={styles.panelHeader}>
        <div>
          <h2 className={styles.panelTitle}>{regionDef.label}</h2>
          <div className={styles.panelSubtitle}>
            {queryDisplay} ·{" "}
            <strong>
              {summary?.k ?? 0} / {summary?.n ?? 0}
            </strong>{" "}
            studies significant · <UberonLink id={regionDef.uberon} />
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close panel"
          className={styles.closePanelBtn}
        >
          ×
        </button>
      </div>

      {regionDef.note && <p className={styles.panelNote}>{regionDef.note}</p>}

      <div className={styles.panelLinks}>
        <Link href={geneSearchHref} style={linkStyle}>
          → Show raw data tables for {queryDisplay}
        </Link>
      </div>

      <PanelSection
        title={`Contributing studies (${regionStudies.length})`}
      >
        {regionStudies.length === 0 ? (
          <p className={styles.emptyPanelText}>
            No brain-tagged studies with statistical readouts tested{" "}
            <strong>{queryDisplay}</strong> directly in {regionDef.label} under
            the active source filters.
          </p>
        ) : (
          <div className={styles.signalClassList}>
            {regionStudies.map((st) => (
              <StudyEffectCard
                key={`${st.tableName}-${st.regionKey}`}
                study={st}
                signal={signal}
                signalRole={signalRole}
                regionKey={regionDef.key}
                selectedAreaKey={selectedAreaKey}
              />
            ))}
          </div>
        )}
      </PanelSection>
    </div>
  );
}
