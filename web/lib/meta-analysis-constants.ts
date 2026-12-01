export type Method = "fisher" | "cauchy" | "hmp";
export type Direction = "target" | "perturbed";
export type Regulation = "any" | "up" | "down";
export type Biotype = "any" | "protein_coding" | "non_coding" | "lncrna";

export type RankedRow = {
  rank: number;
  central_gene_id: number;
  human_symbol: string;
  method_pvalue: number | null;
  num_tables: number;
  num_pvalues: number;
  gene_flags: string | null;
  llm_pubmed_links: string | null;
  llm_summary: string | null;
  llm_search_date: string | null;
  llm_status: string | null;
  gene_description: string | null;
};

export type CpGroup = {
  assayFilter: string | null;
  conditionFilter: string | null;
  organismFilter: string | null;
  direction: string;
  regulation: string;
  tableName: string | null;
  numSourceTables: number;
  // Exact source tables that fed this group, from the meta DB.
  sourceTableNames: string[];
};

export type DatasetTableMeta = {
  tableName: string;
  shortLabel: string | null;
  mediumLabel: string | null;
  longLabel: string | null;
  pvalueColumn: string | null;
  fdrColumn: string | null;
  effectColumn: string | null;
  assay: string[] | null;
  condition: string[] | null;
  organismKey: string[] | null;
};

export type MetaStatus = {
  attached: boolean;
  stale: boolean;
  builtAt: string | null;
};

export const MOST_SIG_PAGE_SIZE = 10;
export const MOST_SIG_NUM_COLS = 6; // rank, gene, pvalue, tables, pvalues, gene info

/**
 * Gene biotype filter (#193). A single radio that expresses "coding-ness"
 * cleanly, since the old show/hide checkbox model could not represent
 * "only non-coding RNAs" without surfacing protein-coding genes. The
 * `lncrna` gene flag is always a strict subset of `non_coding` in the data,
 * so "Non-coding only" subsumes "lncRNA only".
 */
export const BIOTYPE_OPTIONS: ReadonlyArray<{ key: Biotype; label: string }> = [
  { key: "any", label: "Any" },
  { key: "protein_coding", label: "Protein-coding only" },
  { key: "non_coding", label: "Non-coding only" },
  { key: "lncrna", label: "lncRNA only" },
];

export const BIOTYPE_DEFAULT: Biotype = "protein_coding";

/** Positive "show" flags — categories of interest. */
export const SHOW_FLAG_OPTIONS: ReadonlyArray<{
  key: string;
  label: string;
  href?: string;
}> = [
  {
    key: "nimh_priority",
    label: "NIMH Priority genes version 2023-09-21",
    href: "https://www.nimh.nih.gov/research/priority-research-areas/genomics-research",
  },
  { key: "transcription_factor", label: "Transcription Factors" },
];

/** Negative "hide" flags — broadly-responsive gene families. */
export const HIDE_FLAG_OPTIONS: ReadonlyArray<{ key: string; label: string }> = [
  { key: "heat_shock", label: "Heat shock / chaperones" },
  { key: "mitochondrial_rna", label: "Mitochondrial RNA" },
  { key: "no_hgnc", label: "No HGNC annotation" },
  { key: "pseudogene", label: "Pseudogenes" },
  { key: "ribosomal", label: "Ribosomal proteins" },
  { key: "ubiquitin", label: "Ubiquitin pathway" },
];

export const DEFAULT_SHOW_FLAGS: string[] = SHOW_FLAG_OPTIONS.map((o) => o.key);
export const DEFAULT_HIDE_FLAGS: string[] = HIDE_FLAG_OPTIONS.map((o) => o.key);

export type MethodDescription = {
  key: Method;
  label: string;
  shortLabel: string;
  description: string;
  citation?: string;
  doi?: string;
};

export const METHOD_DESCRIPTIONS: ReadonlyArray<MethodDescription> = [
  {
    key: "hmp",
    label: "Harmonic Mean P-value (HMP)",
    shortLabel: "HMP",
    description:
      "Computes the weighted harmonic mean of p-values with Landau distribution calibration via R\u2019s harmonicmeanp package. Uses all individual p-values directly. Robust to dependency structure between tests.",
    citation: "Wilson (2019), PNAS",
    doi: "10.1073/pnas.1814092116",
  },
  {
    key: "cauchy",
    label: "Cauchy Combination Test (CCT)",
    shortLabel: "Cauchy",
    description:
      "Uses all individual p-values directly. Computes a test statistic as a weighted sum of Cauchy-transformed p-values. Robust to arbitrary dependency structures between p-values.",
    citation: "Liu & Xie (2019), JASA",
    doi: "10.1080/01621459.2018.1554485",
  },
  {
    key: "fisher",
    label: "Fisher\u2019s Method",
    shortLabel: "Fisher",
    description:
      "Combines -2\u00B7\u03A3ln(p) across tables. Pre-collapsed to one p-value per table using a Bonferroni-corrected minimum. Particularly sensitive to any single strong signal. Under H\u2080, the test statistic follows a \u03C7\u00B2 distribution with 2k degrees of freedom (k = number of tables).",
    citation: "Fisher (1925), Statistical Methods for Research Workers",
  },
];

export const DIRECTION_TOOLTIP =
  "Target: rank each gene by how often its expression or activity is a downstream readout (the gene was measured). " +
  "Perturbed: rank each gene by how often it is the upstream experimentally manipulated gene (CRISPRi/CRISPRa, RNAi, knockout, mutant line).";

export const REGULATION_TOOLTIP =
  "All: combine p-values across every contributing row. " +
  "Up-regulated / Down-regulated: restrict each study to rows whose effect-size column is positive (up) or negative (down) before combining. " +
  "Datasets without an effect-size column drop out under up/down.";

export const BIOTYPE_TOOLTIP =
  "Restrict the ranking by gene biotype. " +
  "Protein-coding only: exclude non-coding RNAs and lncRNAs. " +
  "Non-coding only: keep only genes flagged as non-coding RNA (this includes lncRNAs). " +
  "lncRNA only: keep only long non-coding RNAs.";
