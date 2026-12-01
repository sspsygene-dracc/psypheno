import { useEffect, useState } from "react";
import GeneSignificanceSummary, {
  type CombinedPvalues,
  type ContributingTable,
} from "@/components/GeneSignificanceSummary";
import type { Direction, Regulation } from "@/lib/meta-analysis-constants";

type GeneSignificanceFetcherProps = {
  centralGeneId: number;
  direction: Direction;
  regulation: Regulation;
  assayFilter: string | null;
  conditionFilter: string | null;
  organismFilter: string | null;
  assayTypeLabels: Record<string, string>;
};

export default function GeneSignificanceFetcher({
  centralGeneId,
  direction,
  regulation,
  assayFilter,
  conditionFilter,
  organismFilter,
  assayTypeLabels,
}: GeneSignificanceFetcherProps) {
  const [data, setData] = useState<{
    combinedPvalues: CombinedPvalues | null;
    contributingTables: ContributingTable[];
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    // metaAnalysisOnly: the breakdown is restricted to the datasets that fed
    // the selected meta-analysis group (facets + DEG + exclusions).
    const params = new URLSearchParams({
      centralGeneId: String(centralGeneId),
      direction,
      regulation,
      metaAnalysisOnly: "true",
    });
    if (assayFilter) params.set("assayFilter", assayFilter);
    if (conditionFilter) params.set("conditionFilter", conditionFilter);
    if (organismFilter) params.set("organismFilter", organismFilter);
    fetch(`/api/combined-pvalues?${params}`, {
      signal: controller.signal,
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (cancelled || !d) return;
        setData({
          combinedPvalues: d.combinedPvalues ?? null,
          contributingTables: d.contributingTables ?? [],
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [
    centralGeneId,
    direction,
    regulation,
    assayFilter,
    conditionFilter,
    organismFilter,
  ]);

  if (!data) return null;
  return (
    <GeneSignificanceSummary
      combinedPvalues={data.combinedPvalues}
      contributingTables={data.contributingTables}
      assayTypeLabels={assayTypeLabels}
    />
  );
}
