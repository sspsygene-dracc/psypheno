# SSPsyGene consortium — project background & the collated overview table

Context doc for people (and agents) working on **Psypheno**, the public website
at https://psypheno.gi.ucsc.edu/. It explains what the **SSPsyGene** consortium
is, why the data on the site is shaped the way it is, and what the *collated
cross-modality overview table* (the "overview matrix") is meant to show. Nothing
here is code reference — for that, see `docs/development.md`,
`docs/adding-datasets.md`, and `docs/server-architecture.md`.

## Overview

**SSPsyGene** is a research **consortium**: many independent labs, each with its
own experimental speciality, that agreed to study the *same* set of genes in
*comparable* ways. Rather than every group pursuing its own gene list and its own
protocols, the consortium collectively:

- selected a shared panel of **~250 priority neuropsychiatric genes** (the
  "SSPsyGene 250"), and
- committed to a set of **standardized mouse strains and protocols**, so that a
  result produced by one group can be lined up against a result from another.

Roughly **~70 of the ~250 genes have knockout mouse models**, which is what makes
the in-vivo modalities (behavior, morphology, electrophysiology) possible for
those genes.

The point of all this standardization is a single scientific goal: build a
**comparable map of what each of these genes does** — across expression,
behavior, morphology, physiology, and perturbation readouts — and then use that
map as the substrate for follow-on mechanistic work. Psypheno is where that map
is assembled and displayed.

## Why comparability is the whole game

A consortium is only more than the sum of its labs if the results can be
*combined*. Two labs measuring "the effect of knocking out gene X" are only
comparable if they used compatible strains, compatible assays, and compatible
analysis. The shared gene panel + shared protocols are what let Psypheno do
things a single-lab dataset never could — most visibly the **cross-study
meta-analysis** (`/most-significant`), which combines per-gene p-values across
studies, and the **collated overview table** described below.

## The modalities

Each consortium group tends to specialize in one or a few **modalities** —
experimental readout types. These are the **columns** (or column sections) of
the overview matrix. The shipped taxonomy has **seven** modalities (matching
`modalities:` in `data/datasets/globals.yaml`):

| Modality | What it measures | Maps to `assayTypes` | Always shown |
|---|---|---|---|
| **RNA expression** | Bulk / single-cell differential expression | `expression` | — |
| **Behavioral** | Standardized behavioral assays on KO mice / zebrafish (incl. USV, machine-vision, sleep/wake) | `behavior` | ✓ |
| **Morphology** | Cell / tissue morphology phenotypes | *(none yet)* | ✓ |
| **Electrophysiology** | Neuronal physiology / firing properties | *(none yet)* | ✓ |
| **Perturb-seq** | Pooled CRISPR perturbation + sequencing readouts (DEGs, GRN, cell-proportion, splicing) | `perturbation_deg` + `perturbation` | — |
| **Perturb-FISH** | Pooled perturbation + spatial FISH readout, across cell types | `spatial` | — |
| **Protein interactions** | AP-MS protein-protein interactions (bait = perturbed gene, interactor = target) | `ppi` | — |

The canonical machine vocabulary lives in `data/datasets/globals.yaml` under
two blocks: `assayTypes` (`expression, spatial, behavior, perturbation,
perturbation_deg, curated, phenotype, ppi`) is the per-dataset assay tag, and the
`modalities:` block is the **overview-table column taxonomy** built on top
of it. The modality list is a **superset** of the assay vocabulary — it renames
assay keys to user-facing labels and adds **morphology** and
**electrophysiology**, which have no assay type and no data yet (empty
`alwaysShow` placeholders). Four deliberate reconciliations shape the mapping:

- **No standalone FISH column.** The matrix is perturbation-centric (rows =
  perturbed genes). Pure FISH is `spatial` with only *target*-direction links,
  so it produces no perturbed-gene rows; only **perturb-FISH** (a `spatial` table
  with a *perturbed*-direction link) does. A standalone FISH column would always
  be empty here, so it's omitted and can return if non-perturbation spatial data
  ever lands.
- **`curated` / `phenotype` are excluded.** Those datasets (ClinVar, SFARI,
  GeneTrek, Satterstrom, MGI phenotypes) are external annotation databases, not
  SSPsyGene consortium experiments, so they aren't modality columns.
- **Generic `perturbation` folds into Perturb-seq.** The non-DEG, non-spatial
  perturbation readouts — GRN edges, cell-proportion shifts, splicing — join the
  Perturb-seq column so every perturbation table appears somewhere.
- **`ppi` has its own modality.** In AP-MS protein-protein interaction tables,
  the bait is modeled as the `perturbed` gene and the interactor as `target`,
  so keeping `ppi` separate avoids folding interaction partners into Perturb-seq.

This config-driven taxonomy (leaf #211 of the epic) is the shared axis the rest
of the overview-table feature queries — see the epic.

## The collated overview table

The overview table is a **matrix** (`/matrix`):

- **rows** = **perturbed genes** (the 259 SSPsyGene consortium genes in
  `data/sspsygene_genes.txt` that were experimentally perturbed or studied as
  baits in a flagged dataset), and
- **columns** = **modalities** (the readout sections above), rendered in three
  user-selectable modes (#213):
  - **Expanded:** each flagged table expands into sub-columns per readout
    (target genes or phenotypes), forming a `-log10(p)` / signed heatmap;
  - **Summary:** one collapsed column per dataset showing significant vs.
    measured readout counts (`n_sig / n_measured`) alongside the strongest hit;
  - **By readout, across studies:** pools readouts by target gene (RNA
    expression / Perturb-seq / Perturb-FISH) or ontology term (phenotypes),
    showing *k* of *n* studies significant and direction agreement.

Clicking any cell opens a popover / drill-down into the underlying measurements
for that perturbed gene and readout. It is an **overview of the consortium's
research results**, not a single dataset.

### Gaps are permanent and expected

There will **never** be a "complete" overview table. Not every group runs every
assay on every gene: one lab may do behavior on a handful of genes that no other
lab touches; morphology may only ever exist for the genes with KO models; some
combinations will simply never be measured. So the UI is built around **gaps as a
first-class state**:

- Missing cells are shown as gaps, not errors or zeros.
- **"Expensive," low-output modalities** — behavior, morphology,
  electrophysiology — are shown **even when entirely empty**, because a
  *not-yet-run* expensive assay is itself informative (it tells the consortium
  where to invest). These columns are always present.
- Some gaps will fill as more data lands; some never will. That's the intended
  steady state, not a defect.

## Current coverage

Inclusion in `/matrix` is driven strictly by `overview_matrix: true` in a
table's `config.yaml` (not by `sspsygene_grants`). Currently **21 tables across
15 datasets** are flagged `overview_matrix: true`:

- **`prod`-labelled (12 tables across 8 datasets — served on `int` and `prod` via
  `sspsygene-overview.db`, as well as `dev`):**
  - `cui_2026` (2 tables: `cui_2026_deg`, `cui_2026_proteomics`)
  - `dynamic_convergence` (`Perturbed_Baseline_behavior_pvalues`, `behavior`)
  - `hsc-autism-organoid-m5` (2 tables: `hsc_asd_organoid_m5_DE_targets_M5_TFs`, `hsc_asd_organoid_m5_DE_results`)
  - `mouse-perturb-4tf` (2 tables: `mouse_perturb_deg`, `mouse_perturb_clusterprop`)
  - `perturb-fish` (`perturb_fish_astro`)
  - `pruitt_2026` (`pruitt_2026_zf_behavior`, `behavior`)
  - `shi_2026` (`shi_2026_deseq2`)
  - `wang_2026` (2 `ppi` tables: `wang_2026_ppi`, `wang_2026_mut_ppi`)
- **`dev`/`int`-only (9 additional tables across 7 datasets — served on `dev`'s
  preview matrix via `sspsygene-overview-all.db`, not on `int`/`prod`):**
  - `dynamic_convergence_deg` (`dynamic_convergence_23ko_deg`, `perturbation_deg`, `deployTo: [dev]`)
  - `jin_2026_perturb_clear` (`jin_2026_ndd_morph_screen`, `morphology`, `deployTo: [dev]`)
  - `minnd_2026_pipseq` (`minnd_2026_pipseq_deg`, `perturbation_deg`, `deployTo: [dev]`)
  - `sing_2026_behavior` (2 `behavior` tables: `sing_2026_behavior_home_cage`, `sing_2026_behavior_open_field`, `deployTo: [dev]`)
  - `sing_2026_lsfm` (2 `morphology` tables: `sing_2026_lsfm_neun`, `sing_2026_lsfm_iba1`, `deployTo: [dev]`)
  - `yale_zfish_rnaseq` (`yale_zfish_rnaseq_deg`, `deployTo: [dev]`)
  - `zheng_2026` (`zheng_2026_deg`, `deployTo: [dev, int]`)

Notes on scope and status:

- **`behavior` and `ppi` are populated on `prod`**, **`morphology`** is now
  populated on `dev` preview (`jin_2026_perturb_clear` and `sing_2026_lsfm`), and
  **electrophysiology** remains an empty `alwaysShow: true` placeholder until a
  dataset in that modality lands.
- **`fernando-2025`** (multi-gene CNV intervals rather than single-gene
  perturbations) and **`fleck-organoid-grn`** (GRN inference, not an
  experimental perturbation) are **not** flagged `overview_matrix: true`, though
  they remain browsable everywhere else on the site.
- Non-flagged datasets (`ding-cortical-tf-crispri`, `polygenic-risk-20`,
  `zebra-autism`, etc.) likewise remain browsable as normal datasets without
  feeding the overview matrix.

## Paper context

The consortium PIs want an integrated, consortium-wide view of the results, and a
paper showing integrated cross-modality analysis is planned within a couple of
months (targeting roughly autumn 2026). The overview table is the first concrete
step toward that: get the data into a comparable matrix form, display it well,
and decide where to take the integrated analysis from there.

## Pointers into the code

- **Perturbed vs. target direction** is encoded in `data_tables.link_tables`
  (`"column:link_table:direction"`, where direction is `perturbed` or `target`).
  The perturbed link tables `{table}__{link}` join `central_gene_id` →
  `central_gene`; that join is how "every gene perturbed in some dataset" (the
  matrix rows) is derived — no schema change needed.
- **Assay / modality / condition / organism vocab**: `data/datasets/globals.yaml`.
- **Cross-dataset assembly pattern**: `web/pages/api/gene-pair-data.ts` already
  loops all `data_tables` and groups by `assay`; the overview-matrix API is a
  many-gene generalization of it.
- **Per-dataset significant rows & meta-analysis**:
  `web/pages/api/dataset-significant-rows.ts` and the meta-analysis
  `collect_pvalues_for_tables` (`processing/src/processing/combined_pvalues/`).
