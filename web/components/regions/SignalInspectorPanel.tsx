import Link from "next/link";
import { PanelSection, UberonLink, linkStyle } from "@/components/regions/RegionPanel";
import {
  GANDAL_AREAS,
  HUMAN_CORTICAL_LOBE_KEYS,
  type GandalContrast,
} from "@/lib/regions/signal-defs";
import { findRegion } from "@/lib/brain-regions";
import { BOX, DIRECTION, LINK, SIGNIFICANT_ROW } from "@/lib/palette";
import type {
  PairClassHit,
  RegionSignalResponse,
  ShiClassSignal,
} from "@/pages/api/region-signal";
import styles from "./regions.module.css";

export type SignalQueryRole = "none" | "perturbed" | "target" | "pair";

function fmtLogFc(v: number | null): string {
  if (v === null) return "—";
  return `${v > 0 ? "+" : ""}${v.toFixed(3)}`;
}

function fmtFdr(v: number | null): string {
  if (v === null) return "—";
  if (v < 0.0001) return v.toExponential(2);
  return v.toFixed(4);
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
        {cls.minFdr !== null && <> · min FDR {fmtFdr(cls.minFdr)}</>}
        {cls.maxAbsLog2fc !== null && (
          <> · max |log2FC| {cls.maxAbsLog2fc.toFixed(2)}</>
        )}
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
                title={`Pair search: ${pertGeneSymbol} → ${deg.gene} (log2FC ${fmtLogFc(deg.log2fc)}, FDR ${fmtFdr(deg.fdr)})`}
              >
                <span className={styles.topDegName}>{deg.gene}</span>
                <span
                  style={{
                    color: up ? DIRECTION.up : DIRECTION.down,
                    fontWeight: 600,
                  }}
                >
                  {deg.log2fc !== null
                    ? `${up ? "+" : ""}${deg.log2fc.toFixed(2)}`
                    : ""}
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
            color: hit.log2fc === null ? undefined : up ? DIRECTION.up : DIRECTION.down,
            fontWeight: 700,
            fontSize: 12,
          }}
        >
          log2FC {fmtLogFc(hit.log2fc)}
        </span>
      </div>
      <div className={styles.signalClassSub}>
        <span style={sig ? { color: SIGNIFICANT_ROW.accent, fontWeight: 700 } : undefined}>
          FDR {fmtFdr(hit.fdr)}
          {sig ? " *" : ""}
        </span>
        {hit.pval !== null && <> · p = {fmtFdr(hit.pval)}</>}
      </div>
      <div className={styles.signalClassNote}>{hit.note}</div>
    </div>
  );
}

/** Resolve a human region key to the matching Shi 2026 mouse region key. */
function humanToShiKey(humanKey: string): string {
  if (HUMAN_CORTICAL_LOBE_KEYS.has(humanKey)) return "cortex";
  return humanKey;
}

export function SignalInspectorPanel({
  signalRole,
  signal,
  contrast,
  selectedRegionKey,
  selectedAreaKey,
  selectedMultiClass,
  excludedCount,
  onClose,
}: {
  signalRole: SignalQueryRole;
  signal: RegionSignalResponse | null;
  contrast: GandalContrast;
  selectedRegionKey: string | null;
  selectedAreaKey: string | null;
  selectedMultiClass: string | null;
  excludedCount: number;
  onClose: () => void;
}) {
  // ── Empty state (no gene entered yet in Signal mode) ──────────────────
  if (signalRole === "none" || !signal || !signal.found) {
    return (
      <div className={styles.introBox}>
        <h2 className={styles.introHeading}>Gene signal map</h2>
        <p className={styles.introPara}>
          Enter a gene above to paint quantitative regional measurements directly
          onto the human brain:
        </p>
        <div className={styles.explainerCard}>
          <div className={styles.explainerHeading}>How colours are computed</div>
          <ul className={styles.compactList}>
            <li>
              <strong>Measured (target) gene only:</strong> diverging blue/red{" "}
              <code>log2FC</code> across 11 postmortem human Brodmann areas
              (Gandal et al. 2022); green outlines mark <code>FDR &lt; 0.05</code>;
              unassayed cortical parcels stay neutral grey.
            </li>
            <li>
              <strong>Perturbed gene only:</strong> sequential purple scale of
              significant DEG counts (<code>FDR &lt; 0.05</code>) from whole-brain
              mouse in vivo Perturb-seq (Shi et al. 2026), displayed on homologous
              human brain structures.
            </li>
            <li>
              <strong>Perturbed + measured pair:</strong> diverging blue/red{" "}
              <code>log2FC</code> for that specific perturbation → readout pair
              across Shi et al. 2026 cell classes, projected onto homologous human
              structures.
            </li>
          </ul>
        </div>
        <p className={styles.introFootnote}>
          <strong>Not shown on this map:</strong> datasets without a brain-region
          assignment — such as whole-organism behavioural screens, non-brain cell
          lines, and curated gene lists ({excludedCount} currently in the portal).{" "}
          <Link href="/full-datasets" style={linkStyle}>
            Browse all datasets →
          </Link>
        </p>
      </div>
    );
  }

  // ── Perturbed + Target Pair Signal Inspector ──────────────────────────
  if (signalRole === "pair") {
    const pSym = signal.perturbedGene?.symbol ?? "";
    const tSym = signal.targetGene?.symbol ?? "";
    const pSearch = signal.perturbedGene?.humanSymbol ?? pSym;
    const tSearch = signal.targetGene?.humanSymbol ?? tSym;
    const pair = signal.pair;
    const regionDef = selectedRegionKey ? findRegion("human", selectedRegionKey) : null;

    if (!regionDef) {
      return (
        <div className={styles.introBox} data-signal-panel="pair-overview">
          <h2 className={styles.introHeading}>
            {pSym} → {tSym} · Regional pair signal
          </h2>
          <div className={styles.caveatBox} style={BOX.info}>
            <strong>Cross-species projection:</strong> Mouse in vivo Perturb-seq
            (Shi et al. 2026, pre-filtered to <code>FDR &lt; 0.05</code>) shown on
            homologous human brain structures.
          </div>
          <p className={styles.introPara} style={{ marginTop: 8 }}>
            {pair && pair.totalHits > 0 ? (
              <>
                <strong>{pair.totalHits}</strong> cell class
                {pair.totalHits === 1 ? "" : "es"} report{" "}
                <strong>{tSym}</strong> as a significant DEG when{" "}
                <strong>{pSym}</strong> is perturbed.
              </>
            ) : (
              <>
                No cell classes in Shi et al. 2026 report{" "}
                <strong>{tSym}</strong> at <code>FDR &lt; 0.05</code> when{" "}
                <strong>{pSym}</strong> is perturbed.
              </>
            )}
          </p>
          <div className={styles.explainerCard}>
            <div className={styles.explainerHeading}>How colours are computed</div>
            <p className={styles.explainerText}>
              Regions are shaded on a diverging blue/red <code>log2FC</code> scale
              (blue = downregulated, red = upregulated; clamped at ±0.75) using
              the strongest-magnitude hit among cell classes uniquely assigned to
              that structure. Structures with no significant hit remain grey.
            </p>
          </div>
          <p className={styles.introPara} style={{ marginTop: 8 }}>
            <Link
              href={`/?perturbed=${encodeURIComponent(pSearch)}&target=${encodeURIComponent(tSearch)}`}
              style={linkStyle}
            >
              → Open all {pSearch} → {tSearch} rows in gene search
            </Link>
          </p>
        </div>
      );
    }

    const shiKey = humanToShiKey(regionDef.key);
    const regionPair = pair?.regions[shiKey] ?? null;
    const spanHits = (pair?.multiRegionClasses ?? []).filter((c) =>
      c.spans.includes(shiKey),
    );

    return (
      <div data-signal-panel={`pair-${regionDef.key}`}>
        <div className={styles.panelHeader}>
          <div>
            <h2 className={styles.panelTitle}>{regionDef.label}</h2>
            <div className={styles.panelSubtitle}>
              Pair signal ({pSym} → {tSym}) · <UberonLink id={regionDef.uberon} />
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
        <div className={styles.panelLinks}>
          <Link
            href={`/?perturbed=${encodeURIComponent(pSearch)}&target=${encodeURIComponent(tSearch)}`}
            style={linkStyle}
          >
            → All {pSearch} → {tSearch} results in gene search
          </Link>
        </div>
        <PanelSection title={`Shi 2026 pair hits in ${regionDef.label}`}>
          {regionPair && regionPair.classes.length > 0 ? (
            <div className={styles.signalClassList}>
              {regionPair.classes.map((hit) => (
                <PairHitCard key={hit.cellType} hit={hit} />
              ))}
            </div>
          ) : (
            <p className={styles.emptyPanelText}>
              No significant Shi 2026 hit (FDR &lt; 0.05) for {pSym} → {tSym} in{" "}
              {regionDef.label}.
            </p>
          )}
        </PanelSection>
        {spanHits.length > 0 && (
          <PanelSection title="Multi-region classes spanning this structure">
            <div className={styles.signalClassList}>
              {spanHits.map((hit) => (
                <PairHitCard key={hit.cellType} hit={hit} />
              ))}
            </div>
          </PanelSection>
        )}
      </div>
    );
  }

  // ── Perturbed-gene-only Signal Inspector (Shi 2026 on homologous human) ─
  if (signalRole === "perturbed") {
    const geneSym = signal.perturbedGene?.symbol ?? signal.gene?.symbol ?? signal.query;
    const searchSym = signal.perturbedGene?.humanSymbol ?? geneSym;

    const multiObj = selectedMultiClass
      ? signal.mouse.multiRegionClasses.find((c) => c.cellType === selectedMultiClass) ?? null
      : null;

    if (multiObj) {
      return (
        <div data-signal-panel="multi">
          <div className={styles.panelHeader}>
            <div>
              <h2 className={styles.panelTitle}>{multiObj.cellType}</h2>
              <div className={styles.panelSubtitle}>
                Multi-region / pan-brain cell class · Shi et al. 2026 (mouse in vivo)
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
          <PanelSection title={`Perturbation DEGs for ${geneSym}`}>
            <ShiClassCard cls={multiObj} pertGeneSymbol={searchSym} />
          </PanelSection>
        </div>
      );
    }

    const regionDef = selectedRegionKey ? findRegion("human", selectedRegionKey) : null;
    if (!regionDef) {
      return (
        <div className={styles.introBox} data-signal-panel="pert-overview">
          <h2 className={styles.introHeading}>
            {geneSym} · Perturbation signal map
          </h2>
          <div className={styles.caveatBox} style={BOX.info}>
            <strong>Cross-species projection:</strong> Mouse in vivo Perturb-seq
            (Shi et al. 2026, pre-filtered to <code>FDR &lt; 0.05</code>) shown on
            homologous human brain structures.
          </div>
          {signal.mouse.inShi ? (
            <p className={styles.introPara} style={{ marginTop: 8 }}>
              <strong>{signal.mouse.totalDegs.toLocaleString()}</strong>{" "}
              significant DEGs (FDR &lt; 0.05) across{" "}
              <strong>{signal.mouse.totalClassesWithHits}</strong> of 22 brain
              cell classes (mouse ortholog:{" "}
              <code>{signal.mouse.perturbationSymbolInShi}</code>). Click any
              structure (or switch to <strong>Coronal sections</strong> for
              Hippocampus &amp; Striatum) to inspect DEGs.
            </p>
          ) : (
            <p className={styles.introPara} style={{ marginTop: 8 }}>
              No significant DEGs (FDR &lt; 0.05) reported for{" "}
              <strong>{geneSym}</strong> in Shi et al. 2026 whole-brain
              Perturb-seq (either not in the 1,947-gene library or zero DEGs
              passed FDR &lt; 0.05).
            </p>
          )}
          <div className={styles.explainerCard}>
            <div className={styles.explainerHeading}>How colours are computed</div>
            <p className={styles.explainerText}>
              Structures are shaded on a log-scaled purple ramp by the number of
              significant DEGs (<code>FDR &lt; 0.05</code>) in cell classes
              uniquely assigned to that homologous structure (0 = grey). Mouse
              whole-isocortex classes colour all cortical lobes identically (no
              human lobe breakdown). Multi-region &amp; pan-brain classes stay in
              the cards below rather than being double-counted.
            </p>
          </div>
          {signal.mouse.corticalPerturb.length > 0 && (
            <PanelSection title="Additional cortical perturbation studies">
              <ul className={styles.compactList}>
                {signal.mouse.corticalPerturb.map((cp) => (
                  <li key={cp.tableName}>
                    <Link
                      href={`/full-datasets?select=${encodeURIComponent(cp.tableName)}`}
                      style={linkStyle}
                    >
                      {cp.label}
                    </Link>
                    : <strong>{cp.nSig.toLocaleString()}</strong> significant of{" "}
                    {cp.nTested.toLocaleString()} rows
                  </li>
                ))}
              </ul>
            </PanelSection>
          )}
          <p className={styles.introFootnote}>
            <strong>Not shown on this map:</strong> datasets without a
            brain-region assignment ({excludedCount} in the portal).{" "}
            <Link href="/full-datasets" style={linkStyle}>
              Browse all datasets →
            </Link>
          </p>
        </div>
      );
    }

    const shiKey = humanToShiKey(regionDef.key);
    const isCorticalLobe = HUMAN_CORTICAL_LOBE_KEYS.has(regionDef.key);
    const regionSig = signal.mouse.regions[shiKey] ?? null;
    const spanningMulti = signal.mouse.multiRegionClasses.filter((c) =>
      c.spans.includes(shiKey),
    );

    return (
      <div data-signal-panel={regionDef.key}>
        <div className={styles.panelHeader}>
          <div>
            <h2 className={styles.panelTitle}>{regionDef.label}</h2>
            <div className={styles.panelSubtitle}>
              {geneSym} perturbed · Mouse in vivo (Shi 2026) ·{" "}
              <UberonLink id={regionDef.uberon} />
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

        <div className={styles.panelLinks}>
          <Link href={`/?perturbed=${encodeURIComponent(searchSym)}`} style={linkStyle}>
            → All perturbation results for {searchSym} in gene search
          </Link>
        </div>

        {isCorticalLobe && (
          <div className={styles.caveatBox} style={BOX.info}>
            <strong>Whole-cortex resolution:</strong> Shi et al. 2026 profiles
            mouse isocortex without human lobe subdivisions, so all cortical
            lobes display the same cortical DEG classes below.
          </div>
        )}

        <PanelSection
          title={`Unambiguous cell classes in ${isCorticalLobe ? "Cerebral cortex" : regionDef.label} (Shi 2026)`}
        >
          {regionSig && regionSig.classes.length > 0 ? (
            <div className={styles.signalClassList}>
              {regionSig.classes.map((cls) => (
                <ShiClassCard key={cls.cellType} cls={cls} pertGeneSymbol={searchSym} />
              ))}
            </div>
          ) : (
            <p className={styles.emptyPanelText}>
              0 significant DEGs (FDR &lt; 0.05) reported in cell classes
              exclusively assigned to {isCorticalLobe ? "cerebral cortex" : regionDef.label}.
            </p>
          )}
        </PanelSection>

        {spanningMulti.length > 0 && (
          <PanelSection title="Multi-region classes spanning this structure">
            <p className={styles.broaderNote}>
              Not added to {regionDef.label}&rsquo;s colour fill because these
              cell classes combine multiple brain structures.
            </p>
            <div className={styles.signalClassList}>
              {spanningMulti.map((cls) => (
                <ShiClassCard key={cls.cellType} cls={cls} pertGeneSymbol={searchSym} />
              ))}
            </div>
          </PanelSection>
        )}

        {(isCorticalLobe || regionDef.key === "cortex") &&
          signal.mouse.corticalPerturb.length > 0 && (
            <PanelSection title="Additional in vivo cortical perturbation studies">
              <ul className={styles.compactList}>
                {signal.mouse.corticalPerturb.map((cp) => (
                  <li key={cp.tableName}>
                    <Link
                      href={`/full-datasets?select=${encodeURIComponent(cp.tableName)}`}
                      style={linkStyle}
                    >
                      {cp.label}
                    </Link>{" "}
                    — <strong>{cp.nSig.toLocaleString()}</strong> significant of{" "}
                    {cp.nTested.toLocaleString()} rows ({cp.nCellTypesSig} cell
                    types with FDR &lt; 0.05)
                  </li>
                ))}
              </ul>
            </PanelSection>
          )}
      </div>
    );
  }

  // ── Measured (target) gene Signal Inspector (Gandal 2022 Human Cortex) ─
  const geneSym = signal.targetGene?.symbol ?? signal.gene?.symbol ?? signal.query;
  const searchSym = signal.targetGene?.humanSymbol ?? geneSym;
  const regionDef = selectedRegionKey ? findRegion("human", selectedRegionKey) : null;
  const statByKey = new Map(signal.human.areas.map((a) => [a.key, a]));

  if (!regionDef) {
    const wc = signal.human.wholeCortex;
    const sigCount = signal.human.areas.filter(
      (a) => a[contrast].fdr !== null && a[contrast].fdr < 0.05,
    ).length;

    return (
      <div className={styles.introBox}>
        <h2 className={styles.introHeading}>
          {geneSym} · Postmortem cortical DE map
        </h2>
        {signal.human.inTable ? (
          <>
            <p className={styles.introPara}>
              Measured in <strong>Gandal et al. 2022</strong> postmortem bulk
              cortex across 11 Brodmann areas (<strong>{sigCount}</strong> of 11
              areas at FDR &lt; 0.05 for {contrast === "asd" ? "ASD" : "dup15q"}{" "}
              vs control). Click any parcel, structure row, or Brodmann bar to
              inspect both contrasts and single-nucleus hits.
            </p>
            {wc && (
              <div className={styles.summaryStatGrid}>
                <div className={styles.summaryStatBox}>
                  <span className={styles.summaryStatLabel}>Whole cortex (ASD)</span>
                  <span className={styles.summaryStatVal}>
                    log2FC {fmtLogFc(wc.asd.log2fc)} · FDR {fmtFdr(wc.asd.fdr)}
                  </span>
                </div>
                <div className={styles.summaryStatBox}>
                  <span className={styles.summaryStatLabel}>Whole cortex (dup15q)</span>
                  <span className={styles.summaryStatVal}>
                    log2FC {fmtLogFc(wc.dup15q.log2fc)} · FDR {fmtFdr(wc.dup15q.fdr)}
                  </span>
                </div>
              </div>
            )}
          </>
        ) : (
          <p className={styles.introPara}>
            <strong>{geneSym}</strong> is not present in{" "}
            <code>gandal_2022_bulk_de_per_region</code>.
          </p>
        )}
        <div className={styles.explainerCard}>
          <div className={styles.explainerHeading}>How colours are computed</div>
          <p className={styles.explainerText}>
            Assayed cortical parcels are shaded on a diverging blue/red{" "}
            <code>log2FC</code> ramp (blue = downregulated, red = upregulated,
            clamped at ±0.75); green borders highlight <code>FDR &lt; 0.05</code>.
            Unassayed cortical parcels, subcortical structures, cerebellum, and
            brainstem remain neutral grey. BA38 (temporal pole) has no separate
            DKT surface parcel and appears in the 11-area chart below.
          </p>
        </div>
        <p className={styles.introFootnote}>
          <strong>Not shown on this map:</strong> datasets without a brain-region
          assignment ({excludedCount} in the portal).{" "}
          <Link href="/full-datasets" style={linkStyle}>
            Browse all datasets →
          </Link>
        </p>
      </div>
    );
  }

  const lobeAreas = GANDAL_AREAS.filter((a) => a.lobeKey === regionDef.key);
  const scHits = signal.human.singleCell.hits.filter((h) => h.lobeKey === regionDef.key);

  return (
    <div data-signal-panel={regionDef.key}>
      <div className={styles.panelHeader}>
        <div>
          <h2 className={styles.panelTitle}>{regionDef.label}</h2>
          <div className={styles.panelSubtitle}>
            Measured gene DE · {geneSym} · <UberonLink id={regionDef.uberon} />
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

      <div className={styles.panelLinks}>
        <Link href={`/?target=${encodeURIComponent(searchSym)}`} style={linkStyle}>
          → All measured-gene results for {searchSym} in gene search
        </Link>
        <Link
          href="/full-datasets?select=gandal_2022_bulk_de_per_region"
          style={linkStyle}
        >
          → Open Gandal 2022 bulk per-region table
        </Link>
      </div>

      <PanelSection title="Gandal 2022 bulk cortex (ASD & dup15q)">
        {lobeAreas.length === 0 ? (
          <p className={styles.emptyPanelText}>
            {regionDef.label} was not assayed in Gandal 2022 bulk cortical RNA-seq.
          </p>
        ) : (
          <div className={styles.signalClassList}>
            {lobeAreas.map((area) => {
              const st = statByKey.get(area.key);
              const isFocus = selectedAreaKey === area.key;
              const asdSig =
                st?.asd.fdr !== null && st?.asd.fdr !== undefined && st.asd.fdr < 0.05;
              const dupSig =
                st?.dup15q.fdr !== null &&
                st?.dup15q.fdr !== undefined &&
                st.dup15q.fdr < 0.05;
              return (
                <div
                  key={area.key}
                  className={styles.signalClassCard}
                  style={
                    isFocus
                      ? { borderColor: LINK.color, background: "#f8fafc" }
                      : undefined
                  }
                >
                  <div className={styles.signalClassHead}>
                    <span className={styles.signalClassName}>{area.label}</span>
                  </div>
                  <div className={styles.areaStatPair}>
                    <span>
                      <strong>ASD:</strong> log2FC {fmtLogFc(st?.asd.log2fc ?? null)} ·{" "}
                      <span
                        style={
                          asdSig
                            ? { color: SIGNIFICANT_ROW.accent, fontWeight: 700 }
                            : undefined
                        }
                      >
                        FDR {fmtFdr(st?.asd.fdr ?? null)}
                        {asdSig ? " *" : ""}
                      </span>
                    </span>
                    <span>
                      <strong>dup15q:</strong> log2FC {fmtLogFc(st?.dup15q.log2fc ?? null)} ·{" "}
                      <span
                        style={
                          dupSig
                            ? { color: SIGNIFICANT_ROW.accent, fontWeight: 700 }
                            : undefined
                        }
                      >
                        FDR {fmtFdr(st?.dup15q.fdr ?? null)}
                        {dupSig ? " *" : ""}
                      </span>
                    </span>
                  </div>
                  <div className={styles.signalClassNote}>{area.mappingNote}</div>
                </div>
              );
            })}
          </div>
        )}
      </PanelSection>

      <PanelSection title="Gandal 2022 single-nucleus DE (FDR < 0.01)">
        {scHits.length > 0 ? (
          <>
            <p className={styles.broaderNote}>
              Pre-filtered by authors to FDR &lt; 0.01 (ingested table covers
              PFC, Parietal, and Occipital cortex).
            </p>
            <div className={styles.scTableWrap}>
              <table className={styles.scTable}>
                <thead>
                  <tr>
                    <th>Cell type</th>
                    <th>Region</th>
                    <th>log2FC</th>
                    <th>FDR</th>
                  </tr>
                </thead>
                <tbody>
                  {scHits.map((h, i) => (
                    <tr key={`${h.region}-${h.cellType}-${i}`}>
                      <td>{h.cellType}</td>
                      <td>{h.region}</td>
                      <td
                        style={{
                          color:
                            (h.log2fc ?? 0) >= 0 ? DIRECTION.up : DIRECTION.down,
                          fontWeight: 600,
                        }}
                      >
                        {fmtLogFc(h.log2fc)}
                      </td>
                      <td>{fmtFdr(h.fdr)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : (
          <p className={styles.emptyPanelText}>
            {regionDef.key === "frontal" ||
            regionDef.key === "parietal" ||
            regionDef.key === "occipital"
              ? `No single-nucleus DEGs at FDR < 0.01 for ${geneSym} in ${regionDef.label}.`
              : `Gandal 2022 snRNA-seq table covers PFC, Parietal, and Occipital only (not ${regionDef.label}).`}
          </p>
        )}
      </PanelSection>
    </div>
  );
}
