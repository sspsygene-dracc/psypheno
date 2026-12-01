import type { CollatedMatrixResponse } from "@/lib/collated-matrix-types";
import { ANATOMY_REGION_LABELS, COARSE_REGION_KEYS } from "@/lib/dataset-tags";
import { COLS_PER_DATASET_OPTIONS } from "@/lib/matrix-formatters";
import styles from "./Matrix.module.css";

/**
 * Expandable "methods" note (#216): how the matrix data is loaded, collapsed,
 * selected, and arranged — the processing behind the display, not a description
 * of the display itself. `data.meta.minSigGroupsFloor` and the columns-per-dataset
 * options are read live so the copy tracks the build instead of drifting.
 */
export function MatrixMethods({ data }: { data: CollatedMatrixResponse }) {
  const m = data.meta;
  const opts = COLS_PER_DATASET_OPTIONS;
  const optsText =
    opts.length > 1
      ? `${opts.slice(0, -1).join(", ")}, or ${opts[opts.length - 1]}`
      : String(opts[0]);
  const [cortexKey, forebrainKey, brainKey, wholeOrgKey] = COARSE_REGION_KEYS;
  const cortexLabel = ANATOMY_REGION_LABELS[cortexKey] ?? cortexKey;
  const forebrainLabel = ANATOMY_REGION_LABELS[forebrainKey] ?? forebrainKey;
  const brainLabel = ANATOMY_REGION_LABELS[brainKey] ?? brainKey;
  const wholeOrgLabel = ANATOMY_REGION_LABELS[wholeOrgKey] ?? wholeOrgKey;

  return (
    <details className={styles.methodsDetails}>
      <summary className={styles.methodsSummary}>
        How to read this matrix &mdash; how the data is loaded and arranged
      </summary>
      <div className={styles.methodsBox}>
        <dl style={{ margin: 0 }}>
          <dt className={styles.methodsTermFirst}>Data content</dt>
          <dd className={styles.methodsDef}>
            <strong>Rows:</strong> Perturbed genes. <strong>Columns:</strong> Measured
            readouts. E.g., gene expression, behavioral measurements. A cell crossed
            by a grey diagonal was <strong>never measured</strong>; a plain pale cell{" "}
            <em>was</em> measured and came back near the bottom of its scale (e.g. a
            p-value at its non-significance clamp).
          </dd>

          <dt className={styles.methodsTerm}>Collapsing repeated measurements</dt>
          <dd className={styles.methodsDef}>
            A single perturbed-gene &times; readout pair is sometimes measured multiple
            times within one dataset, e.g., across cell types. We collapse those to
            one cell, keeping the <strong>most significant</strong> result (the
            smallest p-value). For example, the mouse cortical perturb-seq
            differential expression is measured separately in each cortical cell
            type; the matrix shows the single strongest cell type&rsquo;s result, not
            a per-cell-type breakdown.
          </dd>

          <dt className={styles.methodsTerm}>Choosing the top columns per dataset</dt>
          <dd className={styles.methodsDef}>
            You choose how many top columns per dataset to show &mdash; {optsText}{" "}
            &mdash; with the <em>Columns per dataset</em> control. &ldquo;Top&rdquo;
            is by cross-perturbation <strong>convergence</strong>: a target-gene
            column qualifies only when it is significant (FDR &lt; 0.05) for at
            least {m.minSigGroupsFloor} distinct perturbations (a gene perturbed in
            two genotypes counts as two), then qualifying columns are ranked by how
            many perturbations they are significant in (most convergent first), ties
            broken by the strongest p-value, and the top N per dataset are kept. Only
            perturbations of genes shown as rows here (the SSPsyGene consortium
            genes) count toward this tally. The significance of a single readout does
            not decide whether it becomes a column: one extremely significant
            response to one perturbation is not enough. Phenotype columns
            aren&rsquo;t filtered this way &mdash; every distinct phenotype is
            shown. Studies that perturbed a single gene under several conditions are
            shown as a compact block instead: one column per condition (e.g. genotype
            &times; time point), whose cell counts the readouts significant in that
            condition.
          </dd>

          <dt className={styles.methodsTerm}>The Summary view</dt>
          <dd className={styles.methodsDef}>
            <em>Summary</em> collapses each dataset to a single column, whose cell
            counts <strong>how many of that dataset&rsquo;s readouts came back
            significant</strong> for the perturbed gene. That count is taken over{" "}
            <em>every</em> readout the dataset measured &mdash; not just the top
            columns shown above, and not subject to the {m.minSigGroupsFloor}
            -perturbation convergence bar &mdash; so a readout that responds to only
            one gene still counts. It is therefore not the same thing as asking for
            one column per dataset above. The color is on a <strong>log scale</strong>
            , because the counts run from a handful of behavioral parameters to
            thousands of differentially expressed genes. Click a cell for the exact
            counts and the dataset&rsquo;s strongest single result. We show a count
            rather than a percentage because datasets differ in whether they store
            their non-significant readouts at all, which would make the denominators
            mean different things.
          </dd>

          <dt className={styles.methodsTerm}>
            The &ldquo;by readout, across studies&rdquo; view
          </dt>
          <dd className={styles.methodsDef}>
            Pools readouts across studies so that each column is one readout,
            whichever study measured it. RNA readouts (Perturb-seq, perturb-FISH and
            expression datasets) are pooled by readout gene, matched across species.
            Phenotype readouts are pooled by ontology term (Mammalian and Zebrafish
            Phenotype Ontology, Cell Ontology): a column such as &ldquo;Locomotor
            behavior&rdquo; combines every measure the studies map to that term, and
            its label shows how many; click the label for the list. The unit is the{" "}
            <strong>study</strong>: a paper&rsquo;s datasets count once, and so do
            two papers that report the same experiment. A study counts as{" "}
            <strong>significant</strong> for a pair if any of its tests &mdash; any
            cell type, condition, method or pooled measure &mdash; has FDR &lt; 0.05;
            a cell-type-specific hit is a real hit. Studies that test a pair in many
            ways therefore get more chances; each study&rsquo;s tests are listed when
            you click a cell. The cell&rsquo;s upper-left triangle is <em>k</em>/
            <em>n</em> (of <em>n</em> studies that measured the pair, <em>k</em>{" "}
            found it significant); the lower-right is direction agreement among those{" "}
            <em>k</em>. For a gene column a study&rsquo;s direction is the effect sign
            at its most significant test; for a phenotype column, a study with
            significant measures in both directions counts as having no single
            direction and adds to neither side. The{" "}
            <strong>Lower triangle: Agreement</strong> switch recolors that triangle
            by concordance instead: dark slate where two or more significant studies
            agree on direction, orange where they disagree. Non-significant studies
            don&rsquo;t take part, since the sign of a non-significant effect is close
            to a coin flip. A significant cell with only one significant study gets a
            grey lower triangle (nothing to compare); a tile stays one color only
            when no study found the pair significant. Cells measured by a single
            study are faded, since 1 of 1 is not convergence. Studies that publish
            only their hits contribute their inferred tested-but-not-significant
            pairs to <em>n</em> (below). Phenotype columns come first; gene columns
            are ranked by how many perturbed genes are significant for them in two or
            more studies, then by total significant studies.
          </dd>

          <dt className={styles.methodsTerm}>
            Sources that publish only significant results
          </dt>
          <dd className={styles.methodsDef}>
            Some screens publish only their hits, so an absent result could mean
            either &ldquo;tested, not significant&rdquo; or &ldquo;never
            measured&rdquo;. For pooled Perturb-seq screens we recover part of the
            difference: every perturbation is read out on the same cells, so a gene
            reported as a hit for <em>any</em> perturbation in a cell type was
            measured for every perturbation tested in that cell type. Those pairs are
            drawn as <strong>tested, not significant (inferred)</strong> and count
            toward the Summary view&rsquo;s &ldquo;measured&rdquo; totals. A
            perturbation counts as tested in a cell type only if it has at least one
            reported result there. Perturbations on the paper&rsquo;s library list
            with no reported result at all are assumed tested in every cell type the
            table covers; this is a weaker assumption and is labelled as such.
            Readouts that were never a hit anywhere stay &ldquo;no data&rdquo;. No
            p-values or effect sizes are imputed.
          </dd>

          <dt className={styles.methodsTerm}>Grouping columns</dt>
          <dd className={styles.methodsDef}>
            In the by-study views, <em>Group columns by</em> sorts whole datasets into
            groups, shown as a band above the dataset headings: by{" "}
            <strong>modality</strong> (the default), or by a dataset tag &mdash;{" "}
            <strong>model system</strong>, <strong>region</strong>,{" "}
            <strong>species</strong> (the organism the experiment was done in) or{" "}
            <strong>experiment type</strong> (how the genes were perturbed: CRISPR
            knockout, CRISPRi, CRISPRa, knockdown, patient lines, &hellip;). Groups
            come in a fixed order; inside a group the columns keep their usual
            order, by modality and then dataset. Tags are set per table, so a paper
            whose tables differ can land in two groups. <strong>Region</strong> is
            coarse on purpose: a table can carry several anatomy (UBERON) terms, and
            it goes to the first of <em>{cortexLabel.toLowerCase()}</em> (including
            the cerebral lobes), <em>{forebrainLabel.toLowerCase()}</em>, and{" "}
            <em>{brainLabel.toLowerCase()}</em> that contains <em>all</em> of them
            &mdash; so a table tagged with both cortex and striatum counts as{" "}
            {forebrainLabel.toLowerCase()}. Tables outside the brain go to{" "}
            <em>{wholeOrgLabel.toLowerCase()}</em> (e.g. zebrafish larva behavior)
            when tagged as whole organism; datasets outside the brain (other than{" "}
            {wholeOrgLabel.toLowerCase()}) and datasets without anatomy terms (such
            as curated resources or cell lines) land in the unregioned{" "}
            <em>No anatomy</em> group. Clustering the columns replaces the grouping
            with a similarity order.
          </dd>

          <dt className={styles.methodsTerm}>Clustering rows and columns</dt>
          <dd className={styles.methodsDefLast}>
            By default rows are alphabetical and columns are grouped by modality and
            dataset (see above). The <em>Cluster</em> toggles reorder rows and/or
            columns so similar profiles sit together, computed in your browser over
            the currently visible datasets and columns. Cells at their metric&rsquo;s{" "}
            <strong>non-significance clamp</strong> (p or FDR &ge; 0.1, in either
            direction for signed effects; in the Summary view, zero significant
            readouts) are set aside first and treated like missing data: they are
            real measurements, but they all say the same thing &mdash;{" "}
            <em>nothing here</em> &mdash; and in a screen where most cells are
            non-hits they otherwise make unrelated rows look like perfect matches
            and swamp the real signal. That bites hardest where the widest-coverage
            dataset is also the emptiest: the perturb-FISH screen summarizes 87 of
            the 90 genes and finds nothing in 63 of them, so left in, a shared
            &ldquo;nothing&rdquo; there was the only thing most pairs of genes had in
            common. Effect ratios have no such clamp and are always kept. Each
            column is then min&ndash;max normalized over its surviving values to a
            common 0&ndash;1 scale (so &minus;log10(p), signed effects, and ratios
            become comparable); the distance between two rows (or columns) is the
            mean absolute difference over only the cells they <em>both</em> have, so
            the matrix&rsquo;s many gaps don&rsquo;t dominate; the order comes from
            average-linkage hierarchical clustering, with a fast nearest-neighbor
            fallback for very large axes. Rows left with no significant cell at all
            have nothing to be clustered on and settle in an arbitrary block.
          </dd>
        </dl>
      </div>
    </details>
  );
}
