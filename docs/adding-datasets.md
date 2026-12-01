# How to Add a Dataset to SSPsyGene

This guide walks you through every step of adding a new dataset to the SSPsyGene
website. Follow it carefully from top to bottom.

**What happens when you add a dataset:** You download data from a paper, convert
it to a clean CSV or TSV file, write a YAML configuration file that describes it,
and then load it into the database. The website then automatically shows the data
on gene pages.

---

## Table of Contents

1. [Get the data](#step-1-get-the-data)
2. [Create a dataset directory](#step-2-create-a-dataset-directory)
3. [Preprocess the data](#step-3-preprocess-the-data-to-csvtsv)
4. [Write config.yaml](#step-4-write-configyaml)
5. [Test on the server](#step-5-test-on-the-server)
6. [Commit to git](#step-6-commit-to-git)
7. [Deploy](#step-7-deploy)
8. [Pooling phenotype columns](#pooling-phenotype-columns-overview_matrix_phenotype_terms)
9. [Declaring data reused from another paper](#declaring-data-reused-from-another-paper-evidence_source)
10. [Widening a dataset's destinations (dev → int / prod)](#widening-a-datasets-destinations-dev--int--prod)
11. [Troubleshooting](#troubleshooting)

---

## Step 1: Get the data

Find the supplemental data for the paper you want to add. This is usually:

- A supplementary Excel spreadsheet attached to the paper
- A CSV/TSV download from a database or web portal
- Data files hosted on a data repository (GEO, Zenodo, etc.)

**Important things to write down** (you will need these later):

- The URL where you downloaded the data
- The paper's DOI (e.g. `10.1038/s41586-025-10047-5`)
- The paper's PubMed ID (PMID), if it has one
- Which supplementary table or figure the data comes from
- The full author list, journal name, and publication year

**Do NOT commit raw downloaded files or processed data files to git.** Data
files (especially Excel spreadsheets and large CSVs/TSVs) are large and do not
belong in the repository. Only your preprocessing script and config files should
be committed — the processed files are regenerated on the server by running
your preprocessing script (see Step 6 for details).

---

## Step 2: Create a dataset directory

All datasets live in `data/datasets/`. Create a new directory for your dataset:

```bash
mkdir data/datasets/my-new-dataset
```

**Naming rules:**
- Use lowercase letters, numbers, and hyphens or underscores consistently (no spaces; prefer hyphens for new directories — existing datasets in the repo use both, e.g. `mouse-perturb-4tf`, `geschwind_2026`)
- Make it short but descriptive
- Examples: `psychscreen`, `mouse-perturb-4tf`, `brain-organoid-atlas`, `geschwind_2026`

---

## Step 3: Preprocess the data to CSV/TSV

Your goal is to produce one or more clean **CSV** or **TSV** files that the
loading pipeline can read. Each file will become one "table" on the website.

### What the final file must look like

- **First row** must be column headers
- **One row per data point** (typically one row per gene, or one row per
  gene + condition combination)
- Must have at least one column containing **gene symbols** (e.g. `SHANK3`,
  `Foxg1`, `dlg2`). This is how the website links data to gene pages.
- Numeric columns (p-values, fold changes, etc.) should contain numbers, not
  text like "N/A" — use empty cells for missing values

### Write a preprocessing script

If the raw data is not already in clean CSV/TSV format (and it usually isn't),
write a Python script to convert it. Save this script in your dataset directory.

**Example:** See `data/datasets/mouse-perturb-4tf/preprocess.py` for the
simplest real example, or `data/datasets/hsc-autism-organoid-m5/preprocess.py`
for a multi-sheet Excel case.

Use the **`processing.preprocessing` library** to build a `Pipeline` of
tracked steps. Every step records what it did, and `Pipeline.run()`
auto-emits a per-output sidecar `<output>.preprocessing.yaml` next to
the cleaned data file (#158) so downstream users can audit exactly
which manual changes were applied.

```python
"""
Preprocess My Dataset.

Reads the supplementary Excel file and produces a clean TSV plus a
sidecar results.tsv.preprocessing.yaml provenance log.

Usage:
    python preprocess.py
"""

from pathlib import Path

from processing.preprocessing import (
    GeneSymbolNormalizer,
    Pipeline,
    Tracker,
)

DIR = Path(__file__).resolve().parent


def main() -> None:
    tracker = Tracker()
    normalizer = GeneSymbolNormalizer.from_env()

    (
        Pipeline("results.tsv", tracker=tracker, normalizer=normalizer)
        .read_csv(DIR / "raw.csv")
        .dropna(["gene_symbol"])
        .clean_gene(
            "gene_symbol",
            species="human",
            excel_demangle=True,       # 1-Mar -> MARCHF1
            strip_make_unique=True,    # MATR3.1 -> MATR3
        )
        .write_tsv(DIR / "results.tsv")
        .run()
    )
    # Sidecar results.tsv.preprocessing.yaml has been written next to the
    # cleaned TSV — no explicit tracker.write() call is needed.


if __name__ == "__main__":
    main()
```

**Available pipeline steps** (all chainable, all tracked):
- `read_csv` / `read_tsv` / `from_dataframe` — start the pipeline
- `clean_gene(column, species=..., **rescue_flags)` — gene-name resolution
  (Excel demangle, R make.unique strip, ENSG→symbol via `ensembl_mapper`,
  HGNC ID resolution, manual aliases)
- `dropna(columns)` / `filter_rows(predicate, description=...)` — drops
- `rename(mapping)` / `reorder(columns)` / `drop_columns(columns)` —
  schema reshape
- `transform_column(column, func, description=...)` — one-off custom edits
- `insert_column(name, value, position=None)` — constants or computed cols
- `split_column(source, new_col1, new_col2, sep)` — split a compound
  identifier like `Foxg1_3` into gene + index (keeps the source column)
- `write_csv(path)` / `write_tsv(path)` — finish

For unchanged companion files (e.g. a patient list referenced from another
table), use the free `copy_file(src, dst, tracker=tracker)` helper — it
records a `copy_file` action without loading a DataFrame.

The cross-dataset alias superset `MANUAL_ALIASES_HUMAN` is also exported
from `processing.preprocessing`; merge per-dataset additions on top if
needed.

**Key points:**
- The input path points to wherever you saved the raw file. Raw files are
  gitignored and NOT committed to git.
- The cleaned output (`in_path` in `config.yaml`) is also gitignored and NOT
  committed to git — push it to dev with `sspsygene push-data` (Step 7c), or
  regenerate it from raw inputs via `sspsygene preprocess` / `deploy --preprocess`
  (and fetch locally via `sspsygene pull-data`).
- One `<output>.preprocessing.yaml` sidecar is written per output file
  (next to the cleaned data). **It is gitignored — do not commit it.** Its
  `generated:` timestamp changes every run, so committed copies just churn the
  diff. It is regenerated by `preprocess.py` (and `sspsygene preprocess` /
  deploy `--preprocess`); load-db reads it when present and stores nothing when
  absent. For multi-sheet patterns that
  pd.concat several sub-pipelines into one combined output, call
  `tracker.write_concat(out_path, inputs=[...], **summary)` once after
  the manual `to_csv` to record the concat and emit the sidecar.
- Document where the input data came from in the script's docstring.

Run your script to generate the output file:

```bash
cd data/datasets/my-new-dataset
python preprocess.py
```

Check that the output looks reasonable:

```bash
head -5 results.tsv
wc -l results.tsv
```

---

## Step 4: Write config.yaml

This is the most important step. The `config.yaml` file tells the loading
pipeline everything it needs to know about your dataset. Create the file at:

```
data/datasets/my-new-dataset/config.yaml
```

### Complete annotated example

Below is a fully annotated example. Read every comment carefully.

```yaml
# ============================================================================
# Publication information
# ============================================================================
publication:
  title: "Paper title as printed"   # Headline shown for the paper on /publications.
                                    # Copy the title verbatim (PubMed's esummary
                                    # `title` field is a good source); drop the
                                    # trailing period PubMed appends.
  authors:                          # Full author list, one per line.
                                    # `formatAuthors` displays first/last
                                    # author verbatim (typically `Last, First M.`
                                    # or `First Last`; stay consistent).
    - Last, First M.
    - Last, First M.
    - Last, First M.
  year: 2026                       # Publication year (integer)
  journal: "Nature Neuroscience"    # Journal name
  doi: "10.1038/s41593-025-12345-6" # DOI (without https://doi.org/ prefix)
  pmid: "12345678"                  # PubMed ID as a string, or null if not yet indexed
  sspsygene_grants:                 # SSPsyGene consortium grants acknowledged in the
    - "RM1MH132648"                 #   paper. Empty list `[]` = checked, not consortium-funded.
                                    # Drives the "SSPsyGene-funded" / "Grant number"
                                    # facets on /publications. Look up the paper's
                                    # funding section against this table:
                                    #   UCLA    RM1MH132651
                                    #   UCLA II R56MH143740
                                    #   Rutgers RM1MH133065
                                    #   Yale    RM1MH132648
                                    #   Broad   R01MH128366
                                    #   UCSC    U24MH132628
                                    #   Scripps R01MH137042
                                    #   WUSTL   RM1MH138313
                                    #   SING    RM1MH138309

# ============================================================================
# Who loaded this dataset and when
# ============================================================================
maintainers:
  - name: Your Name                 # Your full name
    email: you@ucsc.edu             # Your email
    date: "2026-03-21"              # Today's date in YYYY-MM-DD format
    comment: Initial table creation  # Short note

# ============================================================================
# Which sites this dataset may be served on — MANDATORY, no default
# ============================================================================
deployTo:
  - dev                             # REQUIRED in every dataset. dev is the
                                    #   build superset: the DB is built once on
                                    #   dev and int/prod are subsetted from it.
  - int                             # Optional. The internal site, behind basic
                                    #   auth — where embargoed / pre-publication
                                    #   data goes.
  - prod                            # Optional. The public site,
                                    #   https://psypheno.gi.ucsc.edu/. Omit
                                    #   until the data is cleared for release.
                                    #   `prod` requires `int` (a dataset on prod
                                    #   is always on int too); `int` can appear
                                    #   without `prod`.

# ============================================================================
# Dataset tags — what biological system the data come from
# (see "Dataset tags" below for the allowed values)
# ============================================================================
model_system: ineurons              # exactly one value
anatomy:                            # UBERON ids; omit only for `curated` / `cell_line`
  - UBERON:0000955                  #   brain
stage: in_vitro                     # optional
stage_detail: "NGN2 day 28"         # optional short free text
experiment_type: crispri            # exactly one value

# ============================================================================
# Tables — this is where the actual data is defined
# One dataset can have multiple tables (e.g. different experiments from
# the same paper). Each table becomes a separate entry on the website.
# ============================================================================
tables:
  - table: my_dataset_degs          # Internal table name. Must be unique across
                                    # ALL datasets. Use lowercase, underscores only.
                                    # Convention: datasetname_description

    # --- Labels (how this table appears on the website) ---

    shortLabel: my_dataset_degs     # URL-safe identifier. Lowercase letters,
                                    # numbers, and underscores ONLY (a-z, 0-9, _).
                                    # No spaces, no hyphens, no uppercase.

    mediumLabel: "Smith 2026 - bulk RNA-seq DEGs in iPSC Cortical Neurons"
                                    # Short display name (shown in table
                                    # headers and dataset cards). MUST follow
                                    # the standardized format:
                                    #   "First Author Year - Assay Medium"
                                    # See "Dataset title format" below for the
                                    # full rule.

    longLabel: "Differentially expressed genes from My Dataset (Smith et al. 2026)"
                                    # Longer descriptive title

    description: >                  # Full description (can be multiple lines
      Differentially expressed genes from RNA-seq analysis of iPSC-derived      # using > for folded text)
      cortical neurons. Includes log2 fold changes and FDR-adjusted p-values
      across multiple cell types.

    # --- Data source ---

    source: "Supplementary Table 2"  # Where you got the data (for your own records)

    in_path: results.tsv            # Path to the data file, RELATIVE to your
                                    # dataset directory. This is the file you
                                    # created in Step 3.

    separator: "\t"                 # Use "\t" for TSV files, "," for CSV files.
                                    # IMPORTANT: must be in quotes!

    # --- Metadata tags ---

    organism: "Homo sapiens (iPSC-derived neurons)"  # Free-form description shown in dataset cards.

    organism_key: human             # Controlled-vocab tag used by the
                                    # /most-significant breakdown radio buttons.
                                    # Must be one of these exact values:
                                    #   human       — Human
                                    #   mouse       — Mouse
                                    #   zebrafish   — Zebrafish
                                    #
                                    # You can use a list if a table genuinely
                                    # mixes organisms (e.g. cross-species
                                    # comparison): organism_key: [human, mouse]
                                    # Omit entirely (or use []) for tables that
                                    # don't fit a single organism — they will
                                    # be excluded from the per-organism
                                    # meta-analysis.
                                    #
                                    # New organism keys are added in
                                    # data/datasets/globals.yaml under
                                    # organismTypes.

    assay: expression               # What type of assay produced this data.
                                    # Must be a key of `assayTypes` in
                                    # data/datasets/globals.yaml — load-db
                                    # refuses anything else. Currently:
                                    #   expression       — Gene Expression (RNA-seq)
                                    #   spatial          — Spatial Transcriptomics
                                    #   behavior         — Behavioral Assays
                                    #   perturbation     — Perturbation Screen
                                    #   perturbation_deg — Perturbation Differential
                                    #                      Expression (DEG)
                                    #   curated          — Curated Database
                                    #   phenotype        — Phenotype Annotation
                                    #   ppi              — Protein-Protein Interaction
                                    #
                                    # You can also use a list for multiple types:
                                    #   assay: [spatial, perturbation]
                                    # New types: see "Adding a new experiment
                                    # type" below.

    condition:                      # Which conditions this data relates to.
      - autism                      # Must be from this list:
      - ndc                         #   autism  — Autism
                                    #   scz     — Schizophrenia
                                    #   bipolar — Bipolar Disorder
                                    #   ndc     — Neurodevelopmental Conditions
                                    # Use [] for an empty list if not condition-specific.

    categories:                     # Free-text tags describing the data.
      - bulk RNA-seq                # These are for browsing/filtering on the website.
      - iPSC-derived neurons        # Use whatever makes sense.
      - cortical development

    links:                          # Supplementary URLs (data downloads, code,
                                    # protocols, GEO accessions, etc.). The
                                    # paper DOI lives in `publication.doi`
                                    # — don't repeat it here.
                                    #
                                    # Each entry is a dict with `url`, an
                                    # optional `label` (becomes the displayed
                                    # link text), and an optional `description`
                                    # (rendered as a hover tooltip).
      - url: https://www.ncbi.nlm.nih.gov/geo/query/acc.cgi?acc=GSE12345
        label: GEO — GSE12345
        description: Raw and processed RNA-seq counts (optional)
      - url: https://github.com/example/analysis-code
        label: GitHub — analysis code
                                    # Bare URL strings are still accepted as a
                                    # back-compat shortcut; they render with
                                    # the hostname as link text.

    # --- Statistical columns ---

    pvalue_column: pvalue           # Which column contains the p-value.
                                    # Use the column name EXACTLY as it appears
                                    # in your CSV/TSV header.
                                    # Can also be a list: [pvalue, pval_interaction]
                                    #
                                    # OPTIONAL — omit this line entirely if your
                                    # data does not have a p-value column.

    fdr_column: padj                # Which column contains the FDR-adjusted p-value.
                                    # Same rules as pvalue_column.
                                    # Also optional — omit if not applicable.

    effect_column: logFC            # Which column contains the signed effect
                                    # size (logFC, log2FC, beta, limma_coef,
                                    # etc.). When set, the gene-search page
                                    # renders a histogram + volcano plot for
                                    # this table at load-db time, with the
                                    # queried gene marked.
                                    #
                                    # OPTIONAL — omit if your table has no
                                    # signed effect-size column. Single value
                                    # only (no list).

    # --- Gene mappings (CRITICAL — read carefully) ---

    gene_mappings:                  # This tells the pipeline which column(s)
                                    # contain gene names and how to link them
                                    # to the central gene database.

      - column_name: gene_symbol    # The column name in your CSV/TSV that
                                    # contains gene symbols.

        link_table_name: gene       # Name for the link table that connects
                                    # your data to the gene database. Usually
                                    # just "gene". If you have multiple gene
                                    # columns, give each a different name
                                    # (e.g. "target_gene", "perturbed_gene").

        species: human              # What species the gene symbols are from.
                                    # Must be one of:
                                    #   human     — Human gene symbols (HGNC)
                                    #   mouse     — Mouse gene symbols (MGI)
                                    #   zebrafish — Zebrafish gene symbols (ZFIN)

        perturbed_or_target: target # Required. Either "perturbed" or "target".
                                    #   target    — the gene whose expression
                                    #               or activity was measured as
                                    #               a readout (most observational
                                    #               datasets, all DEG tables).
                                    #   perturbed — the gene that was
                                    #               experimentally manipulated
                                    #               (CRISPRi/CRISPRa, RNAi,
                                    #               knockout, mutant line) or
                                    #               flagged as the upstream
                                    #               cause (e.g. patient-mutation
                                    #               catalogs, SFARI risk genes).
                                    #
                                    # A perturbation experiment with both a
                                    # perturbed gene column and a measured-readout
                                    # column needs two gene_mappings — one with
                                    # perturbed_or_target: perturbed, one with
                                    # perturbed_or_target: target. Tables can
                                    # also have just one direction (pure-target
                                    # or pure-perturbed).

    # --- Custom field labels / column descriptions (optional) ---
    #
    # fieldLabels lets you add human-readable descriptions to columns.
    # On the website, these appear as tooltip icons (ⓘ) next to column
    # headers — hover over the icon to see the description.
    #
    # Use this to explain what non-obvious columns mean, what units
    # they are in, or any other context a reader would need.
    #
    # KEY:   the column name, lowercased, with non-alphanumeric chars
    #        replaced by underscores (e.g. "Log2(FC)" → "log2_fc_")
    # VALUE: the description text shown in the tooltip
    #
    # Common columns already have global default labels defined in
    # data/datasets/globals.yaml (pvalue, padj, fdr, logfc, basemean,
    # cell_type, etc.). You only need to add fieldLabels for columns
    # that are specific to your dataset or where the global default
    # isn't descriptive enough. Per-table labels override the globals.

    fieldLabels:
      cell_type: "Brain cell type"
      hc_at_birth_sd_: "Head circumference at birth (standard deviations)"
      lr: "Likelihood ratio test statistic"

    # --- Changelog (optional but recommended) ---

    changelog:
      - date: "2026-03-21"
        message: "Initial data load"
```

### Minimal example (simplest possible config)

If your dataset is a simple human expression dataset with one table, here is
the minimum you need:

```yaml
publication:
  authors:
    - Smith, John
    - Doe, Jane
  year: 2026
  journal: "Nature"
  doi: "10.1038/..."
  pmid: null

maintainers:
  - name: Your Name
    email: you@ucsc.edu
    date: "2026-03-21"
    comment: Initial table creation

deployTo:
  - dev

model_system: postmortem
anatomy:
  - UBERON:0000955                  # brain
experiment_type: observational

tables:
  - table: smith_2026_degs
    shortLabel: smith_2026_degs
    mediumLabel: "Smith 2026 - bulk RNA-seq DEGs in Postmortem Brain"
    longLabel: "Differentially expressed genes (Smith et al. 2026)"
    description: "DEGs from RNA-seq of postmortem brain tissue."
    source: "Supplementary Table 1"
    assay: expression
    condition: ["autism"]
    categories:
      - bulk RNA-seq
    organism: "Homo sapiens"
    organism_key: human
    in_path: results.csv
    separator: ","
    pvalue_column: pvalue            # omit if no p-value column
    fdr_column: padj                 # omit if no FDR column
    effect_column: logFC             # omit if no signed effect-size column
    gene_mappings:
      - column_name: gene
        link_table_name: gene
        species: human
        perturbed_or_target: target
```

### Multiple tables from one paper

If a paper has multiple experiments (e.g. different assays, different species),
you add multiple entries under `tables:`:

```yaml
tables:
  - table: smith_2026_human_degs
    shortLabel: smith_2026_human
    # ... all other fields ...
    in_path: human_results.csv

  - table: smith_2026_mouse_degs
    shortLabel: smith_2026_mouse
    # ... all other fields ...
    in_path: mouse_results.csv
```

Each table can have its own data file, gene mappings, assay type, etc.

### Perturbation datasets

If your dataset is from a perturbation experiment (CRISPR screen, knockdown,
overexpression, etc.), you need **two gene mapping entries** — one for the
gene that was perturbed and one for the gene whose expression was measured:

```yaml
    gene_mappings:
      - column_name: target_gene      # The measured gene
        link_table_name: Target_Gene
        species: human
        perturbed_or_target: target

      - column_name: perturbed_gene   # The knocked-out/overexpressed gene
        link_table_name: Perturbed_Gene
        species: human
        perturbed_or_target: perturbed
```

#### Include the table in the cross-modality overview matrix (`overview_matrix`)

The **collated cross-modality overview matrix** (the "red table" at
`/matrix`) shows one row per experimentally-perturbed gene, grouped into
sections by experimental modality. Its rows come **only** from tables that
explicitly opt in with the table-level flag.

Set `overview_matrix: true` on tables that are **genuine consortium
perturbation experiments** — a known gene was experimentally perturbed
(CRISPR(i)/KD/KO, mutation model, Perturb-seq/-FISH, behavioral assay) and a
modality readout exists. Leave it **off** (the default) for curated/phenotype
annotation databases, computationally *inferred* networks (e.g. GRN inference),
and observational cohorts with no molecular diagnosis (e.g. postmortem
disease-vs-control RNA-seq) — those have no experimentally-perturbed gene and
must not become matrix rows. The section a table lands in is derived from its
`assay` via the modality taxonomy in `data/datasets/globals.yaml`.

A flagged table always **expands** into one sub-column per readout, turning its
section into a p-value heatmap. The usual axis is the table's **measured (target)
gene** column:

```yaml
  - table: my_de_results
    overview_matrix: true           # include this table as a matrix source
    assay: perturbation_deg
    pvalue_column: P-Value
    fdr_column: Adjusted_P-Value
    gene_mappings:
      - column_name: target_gene    # -> the sub-column axis
        link_table_name: gene
        perturbed_or_target: target
        species: human
      - column_name: perturbed_gene # -> the matrix rows + the significance groups
        link_table_name: perturbed_gene
        perturbed_or_target: perturbed
        species: human
```

Because expansion is mandatory, the flag has prerequisites and the config fails
loudly at load time without them: a `perturbed` gene mapping, **exactly one**
column axis (a `target` gene mapping, `overview_matrix_phenotype_column`, or
`overview_matrix_phenotype_columns`), and a `pvalue_column`/`fdr_column` — or an
explicit `overview_matrix_metric` for the wide-phenotype axis. A long-phenotype
table can also set `overview_matrix_metric: signed_neglog_p`, which needs both
`pvalue_column` and `effect_column`: the p-value sets the color strength and the
effect sets the direction.

> There used to be a second flag, `overview_matrix_expand`, opting a table into
> the sub-column expansion on top of `overview_matrix`. It dated from a design
> where an unexpanded modality rendered as a single status glyph; #213 removed the
> status columns, which left the bare flag doing nothing at all, so the two were
> merged back into `overview_matrix`. If you find `overview_matrix_expand` in an
> old config, just delete the line.

> **The perturbed column must name the gene you actually perturbed — one per row.**
> It is tempting to point it at a column listing every gene at the affected locus
> (a CNV interval, a deleted region). Don't: every passenger gene in that interval
> then becomes a matrix row, a perturbed-direction meta-analysis entry, and a
> `/?perturbed=<gene>` hit asserting a perturbation nobody performed. Give each row
> a single representative gene — the mutated gene, or the interval's established
> driver — and keep the full list as a plain display column for provenance.
> `data/datasets/hsc-autism-organoid-m5/` (`perturbed_gene` vs `region_genes`) is
> the worked example; it was fixed this way in
> [#226](https://github.com/sspsygene-dracc/psypheno/issues/226).

Requires `overview_matrix: true`, both a `perturbed` and a `target` gene mapping,
and both `pvalue_column` and `fdr_column` — the loader raises if any is missing.

A target gene becomes a sub-column when it is FDR-significant (`< 0.05`) across at
least *N* **distinct perturbed-side values** of the perturbed gene column — i.e. the
number of distinct perturbed *genes*, which is the honest unit of convergence. Two
genotypes that perturb the same gene (the ASD organoid table models SHANK3 loss both
as a 22q13.33 deletion and as a point mutation) therefore count once, not twice.
Values that resolve to no perturbed gene don't count (that table's idiopathic-ASD
cohort has no molecular diagnosis, so it contributes no matrix cells either). *N* is the
`--min-sig-groups` build floor (`overview-matrix`); the API picks its own,
higher threshold per request. Each cell holds `-log10` of the most significant
**raw** p-value for that (perturbed gene, target gene) pair, clamped to `[1, 20]`.

Expanding a table is not free: the materialization stores one row per
(perturbed gene, qualifying target) pair. Only expand tables whose target axis is a
genuinely interesting readout.

#### Getting a flagged table onto `/matrix`: which command, which sites

The matrix lives in its own file, `sspsygene-overview.db`, built by a separate
command, so a plain `load-db` or `deploy --load-db` does **not** rebuild it.
When you add or change a flagged table, ask the deploy for it:

```bash
sspsygene deploy --instances dev --load-db --include-overview-matrix
```

If the table is already deployed, rebuild just the matrix instead (no dataset
rebuild):

```bash
sspsygene deploy-overview --instances dev
```

If you forget, a promotion still ships a current matrix: `promote-dev-to-prod` /
`promote-dev-to-int` notice when dev's matrix was built from an older dataset
DB and rebuild it on dev before copying it
([development.md](development.md#deployment)). dev's own `/matrix` stays out
of date until one of the two commands above runs.

Which datasets each site's matrix shows:

| Site | Matrix contains |
| --- | --- |
| dev | **every** flagged table, dev- and int-only ones included ([#241](https://github.com/sspsygene-dracc/psypheno/issues/241)). Columns from a table not cleared for prod are labelled `(Internal only)` / `(Dev only)`. |
| int, prod | flagged tables whose `deployTo` includes **prod** only |

The reason for the split: dev also builds a prod-only copy of the matrix, and
promotion copies that same file to int and prod unchanged. A flagged
preprint that is `deployTo: [dev, int]` therefore shows on dev's matrix but not
on int's until its `deployTo` gains `prod`. (On dev the preview is the
separate file `sspsygene-overview-all.db`, built by
`sspsygene overview-matrix --all-destinations`; `deploy-overview` builds both.)

Two more filters, so "flagged but missing" has a reason:

- **Rows are the 259 SSPsyGene consortium genes only**
  (`data/sspsygene_genes.txt`). A table whose perturbed genes are all outside
  that list contributes nothing. Ingestion is never filtered by it — the table is
  still fully browsable everywhere else on the site.
- **Inclusion is the `overview_matrix` flag, nothing else.** A paper's
  `publication.sspsygene_grants` (the "SSPsyGene" funding tag) does not affect
  the matrix; a paper without SSPsyGene funding can be flagged too.

#### The collapsed Summary column

Every expanded table *also* gets a single collapsed column, served by the matrix
page's **Summary** view ([#234](https://github.com/sspsygene-dracc/psypheno/issues/234)).
Its cell counts how many of the table's readouts came back significant for the
perturbed gene, with the strongest single result alongside it
(`overview_matrix_summary_columns` / `overview_matrix_summary_cells` in
`sspsygene-overview.db`).

Two things to know when adding a dataset:

- **The count spans every readout**, not the sub-columns above — it ignores both
  the convergence floor and the top-*N* cap, so a readout that responds to a
  single perturbation still counts. It is therefore not reachable by asking the
  matrix for one column per dataset.
- **It is a count, not a percentage**, because tables differ in whether they
  store their non-significant readouts at all. A table pre-filtered to its
  significant rows would have `n_sig == n_measured` for every gene, so a fraction
  would read 100% everywhere — declare such tables `significant_only` (below) so
  `n_measured` includes the inferred tested-but-not-significant readouts. If your
  table *does* carry the non-significant rows, keep them — the `n_measured` in the
  popover is then the honest denominator a reader can judge the count against.

The wide-phenotype axis has only a signed `-log10(nominal p)`, so its count is
taken against `|value| >= -log10(0.05)` rather than an FDR; the popover says
which rule produced it. A metric with no significance notion at all
(`activity_ratio`) gets no summary column, and the build logs a warning saying so.

#### The "by readout, across studies" view

Phenotype columns come first and pool through ontology terms (see
[Pooling phenotype columns](#pooling-phenotype-columns-overview_matrix_phenotype_terms)).
The rest of this section is about the gene columns.

The matrix page's **By readout, across studies** view pools the RNA readouts of
every flagged gene-target table (Perturb-seq, perturb-FISH and expression
assays) by readout gene: each column is one gene measured downstream of a
perturbation in any study, and each cell is *k* of *n* studies significant
(any test with FDR < 0.05), plus their direction agreement. A few things follow
for a new dataset:

- **The study is the dataset directory.** Several tables in one
  `data/datasets/<name>/` count as one study, so split one paper into tables
  freely, but don't put two independent studies in one directory.
- **It needs a `target` gene mapping, a p/FDR column, and ideally an
  `effect_column`** (for the up/down direction). Phenotype axes and protein
  interactions aren't pooled.
- It is built with the rest of the matrix (`overview-matrix` /
  `deploy-overview`) — nothing extra to run.

#### Tables that publish only their significant rows (`significant_only`)

Many Perturb-seq supplements list only the hits (e.g. `padj < 0.05`). On the
matrix, every unreported pair would then look like "not measured", although most
were tested and simply weren't significant. For a **pooled screen** the
difference can be partly recovered: all perturbations are read out on the same
cells, so a gene reported as a hit for *any* perturbation in a cell type was
measured for every perturbation tested in that cell type. Declare it:

```yaml
    overview_matrix: true
    significant_only:
      context_columns: [cell_type]       # what "the same screen" means; omit = whole table
      tested_perturbations: [Adnp, Ankrd11, Auts2, ...]   # full library, optional
```

- `context_columns` — columns that define one screen/readout context, usually the
  cell type. A perturbation counts as tested in a context only if it has at least
  one reported row there (a perturbation with too few cells in a cell type has no
  rows there, so it isn't over-claimed).
- `tested_perturbations` — the paper's full perturbation library (guide list in
  the methods/supplement), in the perturbed column's own vocabulary. Needed for
  perturbations with **no reported row at all**, which are otherwise invisible;
  they are assumed tested in every context the table covers, and the matrix labels
  that as the weaker basis. Leave it out if the list isn't available.
- Requires a `perturbed` and a `target` gene mapping and a p/FDR column. Only the
  gene-target axis uses it.

The matrix draws inferred pairs as grey tiles with a dot ("tested, not
significant (inferred)"), and the Summary popover says how many of the measured
readouts were inferred. Nothing is imputed: inferred pairs carry no p-value or
effect size. Readouts never reported for anyone stay "no data". Worked examples:
`zheng_2026`, `mouse-perturb-4tf`, `shi_2026`. If the authors can share the full
(unfiltered) table, prefer that and drop `significant_only`.

#### Implicit (whole-table) perturbed gene (`constant_value`)

Sometimes the perturbed gene isn't a per-row column — the *entire table* is one
perturbation (e.g. a single-gene-KO RNA-seq: every row is a gene measured in an
`ARID1B`-knockout background). Declare that implicit gene with `constant_value`
in place of `column_name`; every row is then linked to it:

```yaml
    gene_mappings:
      - column_name: gene_symbol      # per-row measured (target) gene
        link_table_name: gene
        species: human
        perturbed_or_target: target
      - constant_value: ARID1B        # implicit — the whole table is ARID1B-perturbed
        link_table_name: perturbed_gene
        species: human
        perturbed_or_target: perturbed
```

Set exactly one of `column_name` or `constant_value` per mapping. For a fixed
panel of implicit perturbed genes, combine `constant_value` with
`multi_gene_separator` (e.g. `constant_value: "GENEA,GENEB"` +
`multi_gene_separator: ","`).

### Mouse or zebrafish data

If your gene symbols are from mouse or zebrafish, change the `species` field:

```yaml
    gene_mappings:
      - column_name: gene_symbol
        link_table_name: gene
        species: mouse        # or: zebrafish
        perturbed_or_target: target
```

The pipeline will automatically map mouse/zebrafish genes to their human
orthologs so they appear on the correct gene pages.

Mouse symbols are matched case-insensitively, so lowercase input
(e.g. `shank3`) resolves to the approved symbol (`Shank3`) automatically —
you don't need to do anything special for casing.

### Advanced gene mapping options

These are optional fields you can add to a gene mapping if needed:

```yaml
    gene_mappings:
      - column_name: gene_symbol
        link_table_name: gene
        species: human
        perturbed_or_target: target

        # Skip empty/NaN values silently (instead of warning):
        ignore_empty: true

        # If a column contains multiple genes separated by a delimiter:
        multi_gene_separator: ","
        # Example: a cell containing "SHANK3,NRXN1" will be split into two links
```

**Gene-name cleanup belongs in `preprocess.py`, not `config.yaml`.** The old
`to_upper`, `replace`, `ignore_missing`, and `gene_type` knobs have been
removed from `config.yaml` (using them now fails `load-db`). Do these in your
preprocessing script (Step 3) instead:

- **Fix names that don't match the database** (the old `replace:`) → pass
  `clean_gene(column, species=..., manual_aliases={"OLD": "NEW"})`. For
  `R make.unique`-style `.1`/`.2` suffixes (`MATR3.1` → `MATR3`), the
  default `strip_make_unique=True` already handles it. A *bare-digit* suffix
  (`PPFIBP11` for a second `PPFIBP1` row, as in Seurat `FindAllMarkers` row
  names) can't be stripped safely — `TOX2` is both "second TOX row" and a
  real gene — so look for a plain-symbol column in the source instead (see
  `wamsley-postmortem-autism/preprocess.py`).
- **The table carries stable IDs next to the symbol** (HGNC ID, NCBI/Entrez
  GeneID, Ensembl ID) → pass them as fallbacks:
  `clean_gene(column, species="human", id_columns={"HGNC ID": "hgnc_id",
  "GeneID": "entrez_id"})`. Rows whose symbol doesn't resolve are looked up
  by ID in HGNC's cross-references, which rescues retired or ambiguous
  symbols (`TAZ` → `TAFAZZIN`). Keep the ID columns until after
  `clean_gene`, then drop them if you don't want them shown.
- **Skip values that aren't real gene names** (the old `ignore_missing:`) →
  drop the rows with `.filter_rows(...)` / `.dropna(...)` in preprocess.py,
  or — for control labels and predicted-gene stubs you want to *keep* — use
  the `non_resolving:` block (`control_values` / `record_values`).
- **Ensembl IDs instead of symbols** (the old `gene_type:`) → handled
  automatically; `clean_gene(..., resolve_via_ensembl_map=True)` (the
  default) converts `ENSG…` / `ENSMUSG…` to symbols and preserves the
  original in `<col>_raw`.

See [docs/wrangler_gene_cleanup.md](wrangler_gene_cleanup.md) for the full
gene-cleanup migration guide.

### Column splitting

This is rarely needed. Use it when a column contains two pieces of information
joined by a separator that you want to split apart. Do this in your
`preprocess.py` (see Step 3) with the `split_column` pipeline step — **not** in
`config.yaml`. For example, if a column called `perturbation` contains values
like `Foxg1_0` (gene name + replicate index):

```python
    .split_column(
        source="perturbation",
        new_col1="_perturbation_gene",
        new_col2="_perturbation_idx",
        sep="_",
    )
```

This keeps the original column and adds two new columns. See
`data/datasets/mouse-perturb-4tf/preprocess.py` for a real example.

### Dataset title format

Every table's `mediumLabel` MUST follow the consortium-wide format:

```
First Author Last Name Year - Assay Medium
```

Example: `"Deans 2026 - arrayed CRISPRa/shRNA ECCITE-seq in iGLUT Neurons"`.

The pieces:

- **First Author Last Name** — the surname of the **first author of the
  dataset's actual publication** (the paper listed in `publication.authors`).
  Use this even when the data is redistributed by a portal or aggregator
  paper with a different author — the portal/source can be acknowledged in
  parentheses at the end of the title (e.g. `"… (via PsychSCREEN)"`) or in
  the `source:` field. Compound surnames are kept whole — write
  `"Fernandez Garcia 2026"`, not `"Garcia 2026"`.
- **Year** — the publication year as a 4-digit number.
- **` - `** — a space-dash-space, not a colon (per the 4/21/2026 wrangler
  meeting).
- **Assay** — the technique that produced the data
  (e.g. `bulk RNA-seq`, `Perturb-seq`, `CRISPRi screen`, `Perturb-FISH`,
  `snRNA-seq Pseudobulk DEGs`, `Curated Annotations`).
- **Medium** — what biological system the assay was applied to
  (e.g. `iPSC Cortical Neurons`, `Mouse Cortex`, `iPSC-derived Astrocytes`,
  `Postmortem Brain`, `Zebrafish`).

Datasets with multiple tables from one paper share the author/year prefix and
differentiate by the Assay/Medium half — see e.g. `data/datasets/zebra-autism/`
(`Mendes 2023 - in vivo Functional Screen …` vs
`Mendes 2023 - Sleep-Wake and Visual-Startle Behavior …`).

### Column order

The website shows a table's columns in this order
([#240](https://github.com/sspsygene-dracc/psypheno/issues/240)):

1. the gene columns (every `gene_mappings` `column_name`), in file order;
2. every other column, **in the order of the TSV/CSV header**.

So to reorder a table, reorder the columns your `preprocess.py` writes (e.g.
`out = out[["gene", "condition", "log2FC", "pvalue", "fdr"]]`), re-run it, push
the data and rebuild the DB. There is no separate display order to keep in sync.

If you need an order the file can't give you, list it explicitly:

```yaml
    columnOrder:                    # optional; these columns come first, in
      - perturbation                # this order. Every column not listed
      - gene                        # follows in its default position.
      - log2FC
      - padj
```

Names are matched case-insensitively (like `fieldLabels`); a name that isn't a
column of the file fails the load.

### Links: Cell Browser and other outbound URLs

**For a table.** Add a `links:` list to the table (see the annotated example
above). The links show on the table's dataset card and on its paper on
`/publications`. A UCSC Cell Browser link looks like this
(`data/datasets/velmeshev_2019/config.yaml` has a live one):

```yaml
    links:
      - url: https://autism.cells.ucsc.edu
        label: UCSC Cell Browser
        description: Browse the single-nucleus data by cell type and gene
```

**For a paper with no data table** — the paper belongs in the knowledge base
but the only thing to show is a link out, typically a Cell Browser
([#242](https://github.com/sspsygene-dracc/psypheno/issues/242)). Create a
dataset directory with a `config.yaml` that has `deployTo`, `publication` (a
`doi` is required), an optional `description`, a dataset-level `links:` list,
and **no `tables:` key**:

```yaml
deployTo:
  - dev
  - int
  - prod

publication:
  authors:
    - Doe, J.
    - Roe, R.
  title: "Title of the paper"
  year: 2025
  journal: bioRxiv
  doi: 10.1101/2025.01.01.000000
  sspsygene_grants: []

description: >
  One or two sentences on what the linked resource shows.

links:
  - url: https://my-dataset.cells.ucsc.edu
    label: UCSC Cell Browser
    description: Single-cell multiome of …
```

It appears on `/publications` as a normal paper card with its links and a "No
data table" marker, and follows `deployTo` like any other dataset. There is
nothing to preprocess or push — `sspsygene deploy --instances dev --load-db` is
enough. If the same DOI also has tables in another dataset directory, the two
merge into one paper card. Dataset-level `links:` are only for datasets without
tables; on a dataset that has tables, put the links on the table.

### Adding a new experiment type (assay)

An experiment type is an **assay** key. It decides the section a table is
grouped under in gene search results, the assay filters, and — through a
**modality** — the section it lands in on `/matrix`. Both lists live in
`data/datasets/globals.yaml`. Worked example: protein-protein interactions
(`ppi`, Wang 2026, `data/datasets/wang_2026/`).

1. **Add the assay key and its label** under `assayTypes:`:

   ```yaml
   assayTypes:
     ...
     ppi: "Protein-Protein Interaction"
   ```

2. **Map it to a matrix section** under `modalities:`. Either add it to an
   existing modality's `assayTypes` list, or add a new modality; list order is
   the order of the sections on `/matrix`:

   ```yaml
   modalities:
     ...
     - key: ppi
       label: "Protein interactions"
       assayTypes:
         - ppi
   ```

   Skip this step if the new type should never appear on the matrix.

3. **Use it in the table's config**: `assay: ppi`, plus `overview_matrix: true`
   if it belongs on the matrix (with the prerequisites described above — a
   `perturbed` mapping, one column axis, a p-value/FDR column).

4. **Rebuild**: `sspsygene deploy --instances dev --load-db
   --include-overview-matrix` (the flag rebuilds the matrix too).

`load-db` refuses a table whose `assay` isn't under `assayTypes`, and a modality
that names one, so a typo fails loudly instead of loading an unlabelled table.
The combined p-values on `/most-significant` only use the assays listed under
`metaAnalysisAssays` (differential expression); a new type stays out of them
unless you add it there too — only do that for genuine per-gene DE p-values.
No web code changes are needed for any of this.

### Common mistakes

1. **Wrong `shortLabel` format:** Must be lowercase letters, numbers, and
   underscores only. No hyphens, no spaces, no uppercase. `my-dataset` is
   wrong; `my_dataset` is correct.

2. **Wrong `separator` value:** Must be `","` or `"\t"` — in quotes. Just a
   bare comma or tab character will not work.

3. **Mismatched `column_name`:** The `column_name` in gene_mappings must
   exactly match a column header in your CSV/TSV file (case-insensitive, but
   special characters are replaced with underscores internally).

4. **Wrong `perturbed_or_target` value:** Must be exactly `perturbed` or
   `target` (lowercase, no quotes needed). Each gene_mapping must include this
   field — there is no default and no neutral value.

5. **Duplicate `table` names:** The `table` field must be unique across ALL
   datasets in the entire project, not just within your config file.

6. **Missing or misspelled `deployTo`:** It is mandatory, and `load-db` refuses
   to build without it. See below.

### `deployTo`: which sites may serve this dataset

`deployTo` is a **mandatory** top-level key in every `config.yaml`. It is the
one place that records where a dataset is allowed to appear:

```yaml
deployTo:
  - dev     # required in every dataset
  - int     # optional — the internal, auth-protected site
  - prod    # optional — the public site; requires int
```

Rules, and why they are the way they are:

- **`dev` must always be listed**, even though it will be in every dataset.
  A safety flag should be explicit, not inferred from absence.
- **`prod` requires `int`.** A dataset cannot list `prod` without `int`
  (everything public is also on the internal site, and `promote-dev-to-prod`
  updates both); `int` can appear without `prod` for embargoed /
  pre-publication data.
- **There is no default.** `load-db` fails, naming your file, if `deployTo` is
  missing, empty, not a list, includes an unknown site name, or leaves out
  `dev`. A silent default here would mean publishing embargoed data, so the
  build refuses rather than guessing.
- **A typo warns.** An unrecognized top-level key (`deployto:`, `deplyTo:`)
  logs a warning, so a misspelling shows up as "missing `deployTo`" plus a
  warning naming the key you actually wrote, rather than silently disarming
  the flag.
- **It belongs at the top level, not under a table.** All of a dataset's tables
  share its destinations. A `deployTo` under a `- table:` entry gets the
  per-table unknown-key warning and has no effect.

If you are not sure whether data is cleared for public release, ship it as
`deployTo: [dev]` (or `[dev, int]`) and add `prod` in a follow-up commit once
it is. Widening is a one-line change; un-publishing is not.

### Dataset tags: model system, anatomy, stage, experiment type

Tags describe the biological system the data come from and the kind of
experiment that produced them. They show as chips on /full-datasets and
/publications, drive the species / model system / region filters on
/full-datasets, and the "Group columns by" control on /matrix. Put them at the **top level, directly after the
`deployTo:` block**:

```yaml
deployTo:
  - dev
model_system: ineurons            # required, exactly one value (list below)
anatomy:                          # UBERON CURIEs; required unless model_system: curated / cell_line
  - UBERON:0000955                # brain
stage: in_vitro                   # optional, one value (list below)
stage_detail: "NGN2 induction, day 28"   # optional short free text
experiment_type: crispri          # required, exactly one value (list below)
```

**`model_system`** (exactly one):

| Value | Use for |
| --- | --- |
| `in_vivo` | tissue from a living animal (mouse in vivo Perturb-seq, zebrafish larvae) |
| `postmortem` | human postmortem tissue |
| `organoid` | brain organoids / assembloids |
| `primary_culture` | primary cells cultured from tissue (e.g. fetal cortical radial glia) |
| `ineurons` | iPSC/ESC-derived or directly induced **neurons** — NGN2 iNeurons, iPSC-derived glutamatergic / GABAergic neurons. Prefer this for any stem-cell-derived neuronal culture. |
| `ipsc_other` | other stem-cell-derived 2D cultures that are not neurons (iPSC astrocytes, NPCs) |
| `cell_line` | immortalized lines (HEK293T, ...). No `anatomy`; name the line in `stage_detail`, e.g. `"HEK293T (non-neural)"` |
| `curated` | non-experimental resources: databases, human genetics / association studies, curated gene lists (ClinVar, SFARI, MGI, ...) |

**`anatomy`** — a list of UBERON ids. Choose the most specific term the source
supports, but no more specific than it says. Organoids and stem-cell-derived
cells get their *intended regional identity* (cortical organoid →
`UBERON:0000956` cerebral cortex or `UBERON:0001950` neocortex; NGN2 iNeurons
with no regional identity → `UBERON:0000955` brain). Whole brain →
`UBERON:0000955`; whole larva → `UBERON:0000468` multicellular organism;
Curated datasets and cell lines omit `anatomy` (a cell line is not tissue —
put the line in `stage_detail` instead). Look ids up
in [`data/ontology/uberon_terms.tsv`](../data/ontology/uberon_terms.tsv) (or
EBI OLS) — never guess one. Note `UBERON:0001851` "cortex" is the generic organ
cortex (kidney, adrenal, ...), *not* the cerebral cortex. The region filter
matches subregions automatically: picking "cerebral cortex" also finds datasets
tagged neocortex or a Brodmann area.

**`stage`** (optional): `embryonic`, `fetal`, `postnatal`, `adult`, `larval`,
`in_vitro`. For cell culture / organoids use `in_vitro` and give the age in
`stage_detail` ("organoid day 60", "NGN2 day 28"). `stage_detail` is short
free text (E14.5, P28, 5–7 dpf, "GW 17–20"). Omit both if the source doesn't
say, or the dataset is curated.

**`experiment_type`** (exactly one) — for perturbation studies, *how the genes
were perturbed*; for everything else, what kind of study it is:

| Value | Use for |
| --- | --- |
| `crispr_ko` | Cas9 knockout / loss-of-function edits: pooled CRISPR-KO screens, in vivo Perturb-seq with Cas9, engineered KO lines, stable mutant and F0 crispant zebrafish |
| `crispri` | CRISPR interference (dCas9-KRAB), incl. CRISPRi Perturb-seq / CROP-seq |
| `crispra` | CRISPR activation |
| `knockdown` | RNAi (shRNA / siRNA) or antisense-oligo knockdown |
| `overexpression` | exogenous expression of a wild-type gene, e.g. tagged AP-MS baits |
| `isogenic_variant` | an engineered disease variant compared with the wild-type allele in the same background (knock-in lines, mutant vs wild-type constructs) |
| `patient_lines` | patient-derived iPSCs / neurons / organoids compared with control lines |
| `drug_treatment` | pharmacological treatment |
| `multiple` | one table that combines several of the above (e.g. CRISPRa and shRNA arms in one DEG table) |
| `observational` | no experimental manipulation: postmortem case vs control, age associations, cell-type markers, networks inferred from unperturbed samples |
| `human_genetics` | association statistics from human sequencing cohorts (exome TADA, de novo / inherited burden) |
| `curated` | databases and curated gene lists (ClinVar, SFARI, MGI, ...) |
| `other` | none of the above — say what it is in a YAML comment |

Pick per **table**: if a paper's tables come from different experiment kinds
(a CRISPRi screen next to patient-line organoids), set the dataset value to
the common one and override the others.

**Per-table overrides.** Any of the five keys can also go inside a `- table:`
entry when one table differs; per key, the table value replaces the dataset
value. One key is table-only: **`anatomy_column`** names the column whose rows
say which region they come from (e.g. a per-Brodmann-area table); the table's
`anatomy` then lists the union of regions the column covers.

**Validation.** An unknown `model_system` / `stage` / `experiment_type` value,
or an `anatomy` id not in the vendored UBERON list, fails `load-db` naming your
file. An `anatomy_column` that isn't a column of the table fails too. A missing
`model_system` or `experiment_type`, or missing `anatomy` on a dataset that
is not `curated` or `cell_line`, is an error as well. If a real UBERON term is missing from the
vendored list, ask a developer to add it (`data/ontology/makeDoc.txt`) rather
than editing the TSV by hand.

---

## Step 5: Test on the server

Testing is done on the server (`psygene`). You'll use the **dev**
instance (`sspsygene_website_dev`) to test — dev is the build server
(int and prod never run `load-db`; their databases are subsetted from dev's).

### One-time setup: install conda and the `sspsygene` CLI

If you haven't set up conda on `psygene` yet, you need to do this once. Install
Miniconda by following the official instructions:
https://docs.conda.io/en/latest/miniconda.html

Then create the `sspsygene` environment and install the processing pipeline:

```bash
# Create a new conda environment with Python 3.12
# (3.12, not 3.13: our pinned pandas==2.2.1 has no prebuilt wheel for 3.13,
# so 3.13 forces a fragile source build — see pre-meeting-setup.md.)
conda create -n sspsygene python=3.12
conda activate sspsygene

# Install the sspsygene CLI tool (from the dev checkout's processing directory)
cd /hive/groups/SSPsyGene/sspsygene_website_dev/processing
pip install -e .
```

The `pip install -e .` command installs the `sspsygene` command-line tool in
"editable" mode, meaning it always uses the current code in the repo. You only
need to run this once (or again if dependencies change in `pyproject.toml`).

### Set up your environment (every session)

Each time you SSH in, activate conda and set the environment variables for dev:

```bash
ssh psygene
cd /hive/groups/SSPsyGene/sspsygene_website_dev

# Activate conda (uses whichever standard install path exists)
for f in "$HOME/miniconda3/etc/profile.d/conda.sh" \
         "$HOME/anaconda3/etc/profile.d/conda.sh" \
         "/opt/conda/etc/profile.d/conda.sh"; do
  [ -f "$f" ] && source "$f" && break
done
conda activate sspsygene

# Set environment variables (these point to the dev instance)
export SSPSYGENE_CONFIG_JSON="$(pwd)/processing/src/processing/config.json"
export SSPSYGENE_DATA_DIR="$(pwd)/data"
export SSPSYGENE_DATA_DB="$(pwd)/data/db/sspsygene.db"
```

### 5a. Load just your dataset (fast — ~1 minute)

This builds a temporary database containing **only your dataset**. It's the
fastest way to check if your `config.yaml` is correct:

```bash
sspsygene load-db --dataset my-new-dataset
```

**Note:** This creates a fresh database with only your dataset in it. The
dev website will only show that one dataset. This is fine for testing — you'll
rebuild the full database in the next step.

If this fails, read the error message carefully. Common errors:

- `FileNotFoundError` — your `in_path` is wrong or the file doesn't exist
- `KeyError` — a `column_name` in `gene_mappings` doesn't match any column in
  your data file
- `ValueError` about `short_label` — your `shortLabel` contains invalid characters

Fix the error and try again until this step passes.

### 5b. Load the full database without slow steps

Once your single dataset loads, try loading ALL datasets together. Use
`--no-index` to skip the slow index-creation step:

```bash
sspsygene load-db --no-index
```

This checks that your dataset doesn't conflict with any other dataset (e.g.
duplicate table names). If this works, move on.

### 5c. Load the full database (and derived DBs if needed)

Run the full dataset DB build with all indexes and static exports:

```bash
sspsygene load-db
```

`sspsygene load-db` builds only the main dataset DB (`sspsygene.db`) and static
download files (`exports/`). The derived DBs — `sspsygene-meta.db` (combined
p-values) and `sspsygene-overview.db` / `sspsygene-overview-all.db` (`/matrix`)
— are built separately by `sspsygene meta-analysis` and
`sspsygene overview-matrix` (only needed if you want to refresh those views
for your new dataset; see Step 7a for `--include-overview-matrix`).

### 5d. Check the website on the development site

Open https://psypheno-dev.gi.ucsc.edu in your browser (dev is behind Apache
HTTP basic auth — use your dev/int credentials, or `~/.netrc` for `curl -n`).
The web process auto-detects the rebuilt database (inode/mtime check in
`web/lib/db.ts`) and picks up the new data on the next request, so no service
restart is needed. Then:

1. Search for a gene that should be in your dataset
2. Check that your dataset appears on the gene's page
3. Verify that the data looks correct (column labels, values, etc.)
4. Check the "All Datasets" page to see your dataset listed

---

## Step 6: Commit to git

### What to commit

- `data/datasets/my-new-dataset/config.yaml` — always commit this
- `data/datasets/my-new-dataset/preprocess.py` — always commit this
- Small reference files needed by the preprocessing script (e.g. JSON gene
  lists, mapping files)

### What NOT to commit

- Raw downloaded data files (Excel spreadsheets, original downloads from the
  internet). Add these to `.gitignore`.
- Database files (`.db`, `-wal`, `-shm`) — these are already globally
  gitignored.

### What about the processed CSV/TSV files?

**Do NOT commit the processed CSV/TSV files.** Data files can be large and
bloat the git repository, and Step 1 / `push-data` / `pull-data` are built
around keeping all data payloads gitignored.

Instead, push the gitignored payloads (raw downloads + cleaned `<table>.tsv`/`.csv`)
to dev with `sspsygene push-data <name> --instance dev` (see Step 7c), or
regenerate the cleaned outputs from raw inputs with `sspsygene preprocess` /
`sspsygene deploy --preprocess`. On a fresh local checkout, fetch them with
`sspsygene pull-data`.

### Update .gitignore

Add a `.gitignore` in your dataset directory to exclude raw downloads and
processed data files:

```bash
# data/datasets/my-new-dataset/.gitignore

# Raw downloads
*.xlsx
*.xls
raw_download.csv

# Processed data files (regenerated by preprocess.py)
results.tsv
results.csv
```

### Git commands

If you're not familiar with git, here are the commands:

```bash
# 1. Check what files have changed
git status

# 2. Add the files you want to commit (list each file explicitly)
git add data/datasets/my-new-dataset/config.yaml
git add data/datasets/my-new-dataset/preprocess.py
git add data/datasets/my-new-dataset/.gitignore

# 3. Do NOT add data files (CSV/TSV/Excel)! These should be in .gitignore.
#    Only commit config.yaml, preprocess.py, and small reference files.

# 4. Commit with a descriptive message
git commit -m "Add my-new-dataset: DEGs from Smith et al. 2026"

# 5. Push to GitHub
git push
```

---

## Step 7: Deploy

For wranglers, "deploying" is just **rebuilding the database** on the right
server instance. The three instances (dev, int, prod — see
`docs/server-architecture.md`) each have their own checkout and database on
`/hive`, and each running web process auto-detects when its SQLite file has
been swapped and reopens the connection on the next request — no service
restart, no sudo.

**The database is built once, on dev.** dev holds every dataset; prod's and
int's DBs are derived from dev's by subsetting to the datasets whose `deployTo`
names them (#225). So the shape of a rollout is always the same:

- **Build on dev**, verify at https://psypheno-dev.gi.ucsc.edu.
- **Promote** to whichever instances the dataset's `deployTo` names.

Where a dataset ends up is decided by its `deployTo` list, not by which server
you happen to run a command on:

- **Public datasets** → `deployTo: [dev, int, prod]`.
- **Embargoed / pre-publication datasets** → `deployTo: [dev, int]`, or
  `[dev]` while you are still working on it.
- Widening later is a config edit plus a promotion — see
  *Widening a dataset's destinations* below.

`sspsygene deploy --load-db` against int or prod is **refused**: their DBs come
from dev's build, and rebuilding in place would need that site's checkout to
hold every dev dataset's data files.

There are two ways to do this:

### 7a. From your laptop with `sspsygene deploy` (recommended)

`sspsygene deploy` is a CLI that handles the whole deploy from your laptop:
it pushes your branch (if needed), SSHes to `psygene` (proxy-jumped via
`hgwdev`), runs `git pull`, and optionally runs `load-db` and/or restarts the
web server. Most public-dataset rollouts follow this pattern:

```bash
# 1. Deploy to dev and rebuild the dev DB:
sspsygene deploy --instances dev --load-db
```

Verify at https://psypheno-dev.gi.ucsc.edu. Once you're happy, **promote**:

```bash
sspsygene promote-dev-to-prod     # updates int, then prod (live)
```

Check psypheno-int and psypheno afterwards. To update int alone, for example
for an embargoed dataset, use `sspsygene promote-dev-to-int`.

Each promotion derives that instance's DB from dev's build — keeping only the datasets
whose `deployTo` names it — verifies the result before and after the swap, and
copies dev's `sspsygene-meta.db` and `sspsygene-overview.db` alongside it. No
rebuild, no restart. See [development.md](development.md) for the full flag
reference (`--no-meta-analysis`, `--dry-run`, `--local`).

If a promotion aborts with a "possible embargoed-data leak" banner, **do not
retry** — send the full message to psygene@ucsc.edu. The target instance is
left exactly as it was.

An **embargoed** dataset follows the same path; it just carries
`deployTo: [dev, int]`, so `promote-dev-to-prod` leaves it out automatically.
You no longer deploy "directly to int" — build on dev, promote to int.

Useful `deploy` flags:

- `--preprocess` — also re-run each dataset's `preprocess.py` on the server
  before `load-db`. Use when a `preprocess.py` change has landed and the
  cleaned data files on the server are now stale.
- `--build` — run `npm ci` + `npm run build` on the server, then
  restart the Next.js web service. **Wranglers don't need this** — it's
  only for JS / web code changes (and only Johannes typically runs it,
  since the restart step only works for the user who owns the systemd
  unit). If you genuinely need a web rebuild deployed, ping Johannes.
- `--restart` / `--no-restart` — explicit override of the restart step.
  Default tracks `--build`. Data-only updates don't need a restart
  because the web process auto-detects DB swaps.
- `--no-push` — skip the local `git push` (handy if you've already pushed).
- `--run-tests` — after each site's build, run `scripts/test.sh server` on
  psygene plus `scripts/test.sh e2e` against the deployed URL. Aborts on
  first failure.
- `--include-overview-matrix` — also rebuild the `/matrix` overview after
  `load-db`. Use it whenever you add or change a table flagged
  `overview_matrix: true` (see
  [Getting a flagged table onto `/matrix`](#getting-a-flagged-table-onto-matrix-which-command-which-sites)).

Full reference: `sspsygene deploy --help` and `docs/development.md`.

> **Important:** if your dataset's processed data files (the cleaned
> `results.tsv`, raw downloads) are not yet on the target server's
> `/hive/groups/SSPsyGene/sspsygene_website*/data/datasets/<your-dataset>/`,
> the `load-db` will fail (or silently skip your dataset). Push them first with
> **`sspsygene push-data <name> --instance dev`** (see
> [7c](#7c-push-your-data-files-with-sspsygene-push-data) below), or pass
> `--preprocess` so the server re-runs `preprocess.py` itself.

### 7b. Manual rebuild on dev (fallback)

If `sspsygene deploy` isn't available — or you want to do exactly one step
and nothing else — you can SSH in and rebuild **dev** by hand (remember `int`
and `prod` DBs come from `promote-dev-to-int` / `promote-dev-to-prod`, not
`load-db`):

```bash
ssh psygene
cd /hive/groups/SSPsyGene/sspsygene_website_dev
git pull

# Activate conda and set env vars for dev:
for f in "$HOME/miniconda3/etc/profile.d/conda.sh" \
         "$HOME/anaconda3/etc/profile.d/conda.sh" \
         "/opt/conda/etc/profile.d/conda.sh"; do
  [ -f "$f" ] && source "$f" && break
done
conda activate sspsygene
export SSPSYGENE_CONFIG_JSON="$(pwd)/processing/src/processing/config.json"
export SSPSYGENE_DATA_DIR="$(pwd)/data"
export SSPSYGENE_DATA_DB="$(pwd)/data/db/sspsygene.db"

sspsygene load-db
```

After it finishes, verify at https://psypheno-dev.gi.ucsc.edu (HTTP basic auth),
and then promote to `int` / `prod` as needed:
- Internal: https://psypheno-int.gi.ucsc.edu (`sspsygene promote-dev-to-int`)
- Production: https://psypheno.gi.ucsc.edu (`sspsygene promote-dev-to-prod`)

**Important:** Before rebuilding, make sure the processed data files exist on
the server (processed CSV/TSVs are not committed to git — see
[7c](#7c-push-your-data-files-with-sspsygene-push-data) for how to push them).

### 7c. Push your data files with `sspsygene push-data`

`config.yaml` and `preprocess.py` reach the server through the `git pull` that
`sspsygene deploy` runs. But the processed data files (the cleaned
`results.tsv`, raw downloads) are **gitignored**, so they have to be pushed
separately — otherwise the server's `load-db` fails on a missing `in_path`.
`sspsygene push-data` does that push from your laptop. The full flow:

```bash
# 1. Commit and push your config/preprocess changes:
git commit -am "Add dataset my-dataset"
git push

# 2. Push the gitignored data payloads up to dev. This sends ONLY the raw
#    downloads + cleaned <table>.tsv files (never config.yaml / preprocess.py,
#    which arrive via git pull), group-writable so the next wrangler can
#    overwrite them:
sspsygene push-data my-dataset --instance dev

# 3. Deploy + rebuild the dev DB (7a):
sspsygene deploy --instances dev --load-db
```

`push-data` takes one or more dataset names (there is no implicit "all"),
plus `--instance dev|int|prod` (default `dev`), `--host` (default `hgwdev`),
and `--dry-run`:

```bash
sspsygene push-data sfari psychscreen --instance int
sspsygene push-data my-dataset --instance dev --dry-run   # preview only
```

It pushes only gitignored files, creates the remote dataset dir if missing,
preserves group-write, and warns if any `in_path` named in your `config.yaml`
is absent both locally and on the server (since `load-db` would fail on it).
Unlike the old manual `rsync -av data/datasets/<name>/ …`, it never copies
tracked files, so the server's git tree stays clean for the next `git pull`.

---

## Pooling phenotype columns (`overview_matrix_phenotype_terms`)

Phenotype columns have paper-specific names, so the by-readout view pools them
through ontology terms. Give every column (wide) or value (long) a term:

```yaml
overview_matrix_phenotype_terms:
  "SleepLatencyD": ZP:0131183
  "Excit Upper": CL:0000679
```

Pick the closest term in `PHENOTYPE_TERMS` in
`processing/src/processing/overview_phenotypes.py`. Prefer a broad term you are
sure of over a narrow one you are guessing at. If nothing fits, add a term there:
behavior terms come from uPheno (its MP and ZP terms), cell types from the Cell
Ontology. The config check rejects a term that isn't in that list, and the
overview matrix build warns about columns with no term.

## Declaring data reused from another paper (`evidence_source`)

Papers from one lab sometimes publish the same measurements twice, often with new
ones added. Counting those as two studies would invent agreement, so the overview
matrix counts experiments, not papers. If a table reuses another table's data, give
both the same name:

```yaml
evidence_source: hoffman_brennand_zebrafish_ndd_behavior
```

Tables with the same `evidence_source` count as one study whenever studies are
pooled. Use lowercase letters, digits and underscores. Leave it out for
independent data; each dataset then counts as its own study.

The overview matrix build also compares phenotype tables gene by gene. Cells whose
values match another table get a corner mark and a "same data as" note, and the
build warns if two tables share values but declare no common source. The check
covers phenotype columns only, so declare reused gene-expression data yourself.

## Widening a dataset's destinations (dev → int / prod)

Since #225 this is a **one-line config change plus a promotion** — no rsync
between instance trees, and no rebuild anywhere but dev.

A dataset appears on an instance if and only if its `config.yaml` says so:

```yaml
deployTo:
  - dev
  - int     # add to publish on the internal site
  - prod    # add to publish on the public site; requires int
```

A dataset on prod is always on int too, so `prod` without `int` fails config
validation. Listing `int` alone keeps a dataset off prod.

To widen a dataset that is currently `deployTo: [dev]`:

1. **Edit `deployTo`** in `data/datasets/<name>/config.yaml`, adding `int`
   and/or `prod`. Commit and push — the config reaches every instance via
   `git pull`.
2. **Make sure dev has the data and a current build.** Push the gitignored
   payloads to dev if you haven't (`sspsygene push-data <name> --instance dev`)
   and rebuild there:

   ```bash
   sspsygene deploy --instances dev --load-db
   ```

3. **Promote.** From your laptop or on the server:

   ```bash
   sspsygene promote-dev-to-int      # for int only
   sspsygene promote-dev-to-prod     # for prod (updates int first)
   ```

   Each derives that instance's DB from dev's superset, keeping only the
   datasets whose `deployTo` names it, verifies the result before and after
   the swap, and copies dev's `sspsygene-meta.db` and `sspsygene-overview.db`
   alongside. No restart is needed.

4. **Verify** at https://psypheno-int.gi.ucsc.edu /
   https://psypheno.gi.ucsc.edu.

### Important notes

- **You do not copy data files to int or prod.** Their DBs are derived from
  dev's build, so the raw and cleaned payloads only ever need to exist on dev.
  `sspsygene push-data <name> --instance prod` will in fact **refuse** unless
  `prod` is in that dataset's `deployTo` — pushing a dataset's inputs into an
  instance's tree is a disclosure even if that instance never reads them.
- **You cannot rebuild the DB on int or prod.** `sspsygene deploy --load-db`
  (or `--preprocess`) against either is refused. Build on dev, then promote.
- **Narrowing is not retroactive.** Removing `prod` from `deployTo` keeps the
  dataset out of the *next* promotion; it does not remove it from what prod is
  serving right now. Promote again to apply the change.
- **A dev- or int-only dataset won't appear in `/most-significant` (even on dev),
  nor on `int`/`prod` `/matrix`.** Meta-analysis (`sspsygene-meta.db`) and the
  shared `sspsygene-overview.db` are computed from `prod`-labelled datasets only
  so they can be promoted verbatim. On **dev**, however, `overview-matrix
  --all-destinations` also builds `sspsygene-overview-all.db`, so dev- and
  int-only flagged tables **do** appear on dev's `/matrix` (marked `(Dev only)` /
  `(Internal only)`). Mark a dataset `prod` and rebuild + promote when it is
  ready for `/most-significant` and `int`/`prod` `/matrix`.
- **If a promotion aborts** with a "possible embargoed-data leak" banner, do
  not retry — send the full message to psygene@ucsc.edu. The target is left
  untouched.

---

## Troubleshooting

### "FileNotFoundError: [Errno 2] No such file or directory"

Your `in_path` in config.yaml doesn't match the actual filename. Check:
- Is the file in the right directory?
- Is the filename spelled correctly (case-sensitive)?
- Did you run your preprocessing script to generate it?

### "KeyError: 'gene_symbol'"

A `column_name` in your gene_mappings doesn't match any column in your data
file. Open your CSV/TSV and check the exact column header names. Remember that
the match is case-insensitive, but special characters are replaced with
underscores internally.

### "ValueError: shortLabel ... contains invalid characters"

Your `shortLabel` has characters other than lowercase letters, numbers, or
underscores. Fix it — no hyphens, no spaces, no uppercase.

### "Duplicate table name"

Another dataset already uses the same `table` name. Use a more specific name
that includes your dataset name as a prefix.

### Gene symbols not linking to gene pages

- Check that `species` is correct (human/mouse/zebrafish)
- Check that the gene symbols in your data match standard nomenclature
  (HGNC for human, MGI for mouse, ZFIN for zebrafish)
- If symbols are non-standard, fix them in `preprocess.py` with
  `clean_gene(..., manual_aliases={"OLD": "NEW"})` (see Step 3)
- Lowercase mouse symbols (`shank3`) resolve automatically — they're
  matched case-insensitively, so no extra step is needed

### "Permission denied" during deployment

You need SSH access to the UCSC servers (especially psygene). Contact the
system administrator if you don't have access.

### `git pull` fails with "Permission denied (publickey)" on psygene

The deploy's `git pull` runs **on psygene** and authenticates to GitHub
from there (the server checkouts use a `git@github.com:…` remote). If it
fails with `Permission denied (publickey)`, psygene has no GitHub-usable
key for you. The deploy forwards your laptop's SSH agent (`ssh -A`), so
usually loading your key locally (`ssh-add`) is enough — but if your
agent has no key or forwarding is disabled, generate a key that lives on
psygene and add it to your GitHub account. Both options are written up in
[docs/tutorial/pre-meeting-setup.md](tutorial/pre-meeting-setup.md) →
section 10c ("GitHub access for the deploy's `git pull`").

### The website doesn't show my dataset after deployment

1. Did `sspsygene load-db` actually finish without errors? Re-read its output.
2. Are the `SSPSYGENE_*` env vars pointing at the intended instance's
   directory? A common mistake is rebuilding the int database while the
   vars still point at prod (or vice versa).
3. Try searching for a specific gene that you know is in your dataset.
4. Give the web process a few seconds — it only re-opens the database on
   the next incoming request.

---

## Quick Reference

| What | Command |
|------|---------|
| Load single dataset (fast test) | `sspsygene load-db --dataset NAME` |
| Load all datasets, skip indexing | `sspsygene load-db --no-index` |
| Load all datasets (full build) | `sspsygene load-db` |
| Build on dev (from laptop) | `sspsygene deploy --instances dev --load-db` |
| Publish to internal only | `sspsygene promote-dev-to-int` |
| Publish to production (and internal) | `sspsygene promote-dev-to-prod` |
| Check what an instance is serving | `sspsygene verify-destination <db> --destination prod` |
| Pull data files from a server (fresh machine) | `sspsygene pull-data` |
| Push data files to dev (from laptop) | `sspsygene push-data NAME --instance dev` |
| Manual build on dev (on server) | `cd /hive/groups/SSPsyGene/sspsygene_website_dev && git pull && sspsygene load-db` |

> int and prod have no build command — their DBs are derived from dev's by the
> promote commands. `sspsygene deploy --load-db` against either is refused.

---

## Real Examples

Look at these existing datasets for reference:

- **Simple human expression dataset:** `data/datasets/psychscreen/config.yaml`
- **Perturbation dataset (two gene columns):** `data/datasets/polygenic-risk-20/config.yaml`
- **Mouse dataset:** `data/datasets/mouse-perturb-4tf/config.yaml`
- **Dataset with preprocessing script:** `data/datasets/geschwind_2026/` (see `preprocess.py` and `config.yaml`)
- **Zebrafish dataset:** `data/datasets/zebra-autism/config.yaml`
- **Multi-gene separator:** `data/datasets/fernando-2025/config.yaml` (uses `multi_gene_separator`)
