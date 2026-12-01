import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/router";
import type { DatasetRestriction } from "@/components/DatasetRestrictor";
import {
  BIOTYPE_DEFAULT,
  BIOTYPE_OPTIONS,
  DEFAULT_HIDE_FLAGS,
  DEFAULT_SHOW_FLAGS,
  HIDE_FLAG_OPTIONS,
  SHOW_FLAG_OPTIONS,
  type Biotype,
  type Direction,
  type Method,
  type Regulation,
} from "@/lib/meta-analysis-constants";

const KNOWN_SHOW_FLAGS = new Set(SHOW_FLAG_OPTIONS.map((o) => o.key));
const KNOWN_HIDE_FLAGS = new Set(HIDE_FLAG_OPTIONS.map((o) => o.key));
const DEFAULT_SHOW_SORTED = [...DEFAULT_SHOW_FLAGS].sort().join(",");
const DEFAULT_HIDE_SORTED = [...DEFAULT_HIDE_FLAGS].sort().join(",");

export type RankingState = {
  page: number;
  method: Method;
  direction: Direction;
  regulation: Regulation;
  biotype: Biotype;
  hideFlags: string[];
  showFlags: string[];
  showOther: boolean;
  geneSearch: string;
  assayFilter: string | null;
  conditionFilter: string | null;
  organismFilter: string | null;
  urlInitialized: boolean;
  setPage: (page: number) => void;
  selectMethod: (method: Method) => void;
  selectDirection: (direction: Direction) => void;
  selectRegulation: (regulation: Regulation) => void;
  selectBiotype: (biotype: Biotype) => void;
  selectGeneSearch: (geneSearch: string) => void;
  selectRestriction: (next: DatasetRestriction) => void;
  toggleHideFlag: (flag: string) => void;
  toggleShowFlag: (flag: string) => void;
  toggleShowOther: () => void;
  includeAllShowFlags: () => void;
  includeNoneShowFlags: () => void;
  excludeNoneHideFlags: () => void;
  excludeAllHideFlags: () => void;
};

export function useUrlSyncedRankingState(): RankingState {
  const router = useRouter();

  const [page, setPage] = useState(1);
  const [method, setMethod] = useState<Method>("hmp");
  const [direction, setDirection] = useState<Direction>("target");
  const [regulation, setRegulation] = useState<Regulation>("any");
  const [biotype, setBiotype] = useState<Biotype>(BIOTYPE_DEFAULT);
  const [hideFlags, setHideFlags] = useState<string[]>(() => [
    ...DEFAULT_HIDE_FLAGS,
  ]);
  const [showFlags, setShowFlags] = useState<string[]>(() => [
    ...DEFAULT_SHOW_FLAGS,
  ]);
  const [showOther, setShowOther] = useState(true);
  const [geneSearch, setGeneSearch] = useState("");
  const [assayFilter, setAssayFilter] = useState<string | null>(null);
  const [conditionFilter, setConditionFilter] = useState<string | null>(null);
  const [organismFilter, setOrganismFilter] = useState<string | null>(null);

  // Hydrate state from URL query params once router.isReady becomes true.
  // Adjusted during render so no extra effect cycle is needed.
  const [urlInitialized, setUrlInitialized] = useState(false);
  if (router.isReady && !urlInitialized) {
    setUrlInitialized(true);
    const q = router.query;
    if (
      typeof q.method === "string" &&
      ["fisher", "cauchy", "hmp"].includes(q.method)
    ) {
      setMethod(q.method as Method);
    }
    if (
      typeof q.dir === "string" &&
      ["target", "perturbed"].includes(q.dir)
    ) {
      setDirection(q.dir as Direction);
    }
    if (typeof q.reg === "string" && ["any", "up", "down"].includes(q.reg)) {
      setRegulation(q.reg as Regulation);
    }
    if (
      typeof q.biotype === "string" &&
      BIOTYPE_OPTIONS.some((o) => o.key === q.biotype)
    ) {
      setBiotype(q.biotype as Biotype);
    }
    if (typeof q.assay === "string") setAssayFilter(q.assay);
    if (typeof q.condition === "string") setConditionFilter(q.condition);
    if (typeof q.organism === "string") setOrganismFilter(q.organism);
    if (typeof q.gene === "string") setGeneSearch(q.gene);
    if (typeof q.page === "string") {
      const p = parseInt(q.page, 10);
      if (p >= 1) setPage(p);
    }
    if (typeof q.show === "string") {
      // Intersect with known options so stale flags from old URLs drop out.
      setShowFlags(
        q.show === ""
          ? []
          : q.show.split(",").filter((f: string) => KNOWN_SHOW_FLAGS.has(f)),
      );
    }
    if (typeof q.hide === "string") {
      setHideFlags(
        q.hide === ""
          ? []
          : q.hide.split(",").filter((f: string) => KNOWN_HIDE_FLAGS.has(f)),
      );
    }
    if (typeof q.showOther === "string") {
      setShowOther(q.showOther !== "0");
    }
  }

  // Sync state back to URL (shallow, no navigation). Skip the replace when
  // the next params already equal router.query — that avoids a redundant
  // write on the URL-hydration pass without dropping the user's first
  // interaction.
  useEffect(() => {
    if (!router.isReady || !urlInitialized) return;
    const params: Record<string, string> = {};
    if (method !== "hmp") params.method = method;
    if (direction !== "target") params.dir = direction;
    if (regulation !== "any") params.reg = regulation;
    if (biotype !== BIOTYPE_DEFAULT) params.biotype = biotype;
    if (assayFilter) params.assay = assayFilter;
    if (conditionFilter) params.condition = conditionFilter;
    if (organismFilter) params.organism = organismFilter;
    if (geneSearch) params.gene = geneSearch;
    if (page > 1) params.page = String(page);
    const showSorted = [...showFlags].sort().join(",");
    if (showSorted !== DEFAULT_SHOW_SORTED) params.show = showFlags.join(",");
    const hideSorted = [...hideFlags].sort().join(",");
    if (hideSorted !== DEFAULT_HIDE_SORTED) params.hide = hideFlags.join(",");
    if (!showOther) params.showOther = "0";

    const curr = router.query as Record<string, unknown>;
    const keys = new Set([...Object.keys(curr), ...Object.keys(params)]);
    let changed = false;
    for (const k of keys) {
      const a = curr[k];
      const b = params[k];
      if ((a ?? undefined) !== (b ?? undefined)) {
        changed = true;
        break;
      }
    }
    if (!changed) return;

    router.replace({ pathname: router.pathname, query: params }, undefined, {
      shallow: true,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    method,
    direction,
    regulation,
    biotype,
    assayFilter,
    conditionFilter,
    organismFilter,
    geneSearch,
    page,
    showFlags,
    hideFlags,
    showOther,
    router.isReady,
    urlInitialized,
  ]);

  const selectMethod = useCallback((next: Method) => {
    setMethod(next);
    setPage(1);
  }, []);

  const selectDirection = useCallback((next: Direction) => {
    setDirection(next);
    setPage(1);
  }, []);

  const selectRegulation = useCallback((next: Regulation) => {
    setRegulation(next);
    setPage(1);
  }, []);

  const selectBiotype = useCallback((next: Biotype) => {
    setBiotype(next);
    setPage(1);
  }, []);

  const selectGeneSearch = useCallback((next: string) => {
    setGeneSearch(next);
    setPage(1);
  }, []);

  const selectRestriction = useCallback((next: DatasetRestriction) => {
    setAssayFilter(next.assay);
    setConditionFilter(next.condition);
    setOrganismFilter(next.organism);
    setPage(1);
  }, []);

  const toggleHideFlag = useCallback((flag: string) => {
    setHideFlags((prev) =>
      prev.includes(flag)
        ? prev.filter((f: string) => f !== flag)
        : [...prev, flag],
    );
    setPage(1);
  }, []);

  const toggleShowFlag = useCallback((flag: string) => {
    setShowFlags((prev) =>
      prev.includes(flag)
        ? prev.filter((f: string) => f !== flag)
        : [...prev, flag],
    );
    setPage(1);
  }, []);

  const toggleShowOther = useCallback(() => {
    setShowOther((prev) => !prev);
    setPage(1);
  }, []);

  const includeAllShowFlags = useCallback(() => {
    setShowFlags([...DEFAULT_SHOW_FLAGS]);
    setShowOther(true);
    setPage(1);
  }, []);

  const includeNoneShowFlags = useCallback(() => {
    setShowFlags([]);
    setShowOther(false);
    setPage(1);
  }, []);

  const excludeNoneHideFlags = useCallback(() => {
    setHideFlags([]);
    setPage(1);
  }, []);

  const excludeAllHideFlags = useCallback(() => {
    setHideFlags([...DEFAULT_HIDE_FLAGS]);
    setPage(1);
  }, []);

  return {
    page,
    method,
    direction,
    regulation,
    biotype,
    hideFlags,
    showFlags,
    showOther,
    geneSearch,
    assayFilter,
    conditionFilter,
    organismFilter,
    urlInitialized,
    setPage,
    selectMethod,
    selectDirection,
    selectRegulation,
    selectBiotype,
    selectGeneSearch,
    selectRestriction,
    toggleHideFlag,
    toggleShowFlag,
    toggleShowOther,
    includeAllShowFlags,
    includeNoneShowFlags,
    excludeNoneHideFlags,
    excludeAllHideFlags,
  };
}
