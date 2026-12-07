import json
import logging
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any

from processing.dataset_tags import STUDY_KINDS, DatasetTags, resolve_table_tags
from processing.overview_phenotypes import PHENOTYPE_TERMS
from processing.types.column_utils import (
    normalize_column_name,
    normalize_field_labels,
)
from processing.types.data_load_result import DataLoadResult
from processing.types.gene_mapping import GeneMapping

if TYPE_CHECKING:
    from processing.central_gene_table import CentralGeneTable

logger = logging.getLogger(__name__)


@dataclass
class DatasetLink:
    url: str
    label: str | None = None
    description: str | None = None

    @classmethod
    def from_yaml(cls, raw: Any, table_name: str) -> "DatasetLink":
        if isinstance(raw, str):
            return cls(url=raw)
        if isinstance(raw, dict):
            url = raw.get("url")
            if not isinstance(url, str) or not url:
                raise ValueError(
                    f"table {table_name}: links entry must have a non-empty 'url' "
                    f"field; got {raw!r}"
                )
            label = raw.get("label")
            description = raw.get("description")
            if label is not None and not isinstance(label, str):
                raise ValueError(
                    f"table {table_name}: links[{url}].label must be a string; "
                    f"got {label!r}"
                )
            if description is not None and not isinstance(description, str):
                raise ValueError(
                    f"table {table_name}: links[{url}].description must be a "
                    f"string; got {description!r}"
                )
            return cls(url=url, label=label, description=description)
        raise ValueError(
            f"table {table_name}: links entry must be a URL string or a dict "
            f"with 'url'/'label'/'description'; got {type(raw).__name__}: {raw!r}"
        )

    def to_json_dict(self) -> dict[str, str]:
        out: dict[str, str] = {"url": self.url}
        if self.label is not None:
            out["label"] = self.label
        if self.description is not None:
            out["description"] = self.description
        return out


# Per-table YAML keys that the loader recognizes. Anything else is ignored
# silently today, which makes typos invisible — log a warning so wranglers
# notice (e.g. `data_downloads:` from old #80 context, `field_label:` typo).
_KNOWN_TABLE_KEYS: frozenset[str] = frozenset(
    {
        "table",
        "shortLabel",
        "mediumLabel",
        "longLabel",
        "description",
        "source",
        "assay",
        "condition",
        "organism",
        "organism_key",
        "fieldLabels",
        "columnLabels",
        "columnOrder",
        "categories",
        "links",
        "in_path",
        "separator",
        "gene_mappings",
        "pvalue_column",
        "fdr_column",
        "effect_column",
        "meta_analysis",
        "why_excluded_from_meta_analysis",
        "overview_matrix",
        "overview_matrix_phenotype_column",
        "overview_matrix_phenotype_columns",
        "overview_matrix_metric",
        "overview_matrix_metric_domain",
        "overview_matrix_phenotype_terms",
        "significant_only",
        "evidence_source",
        "overview_matrix_condition_columns",
        "changelog",
        # Internal: dataset-level publication block, merged in by TablesConfig.
        "_publication",
        "publication",
        # Internal: dataset-level `deployTo` list and the dataset directory
        # name, stamped onto every table by TablesConfig.from_yaml_root (#225).
        # Note the *bare* `deployTo` is deliberately NOT recognized here — it is
        # a dataset-level key, so a wrangler who puts it under a table should
        # get the unknown-key warning below rather than a silently ignored flag.
        "_deploy_to",
        "_dataset",
        # Dataset tags (dataset_tags.py): per-table overrides of the dataset's
        # model_system / anatomy / stage / stage_detail / experiment_type, plus
        # anatomy_column.
        "model_system",
        "anatomy",
        "stage",
        "stage_detail",
        "experiment_type",
        "anatomy_column",
        "anatomy_map",
        "study_kind",
        "not_perturbed_reason",
        # Internal: the dataset-level tags, validated and stamped in by
        # TablesConfig.from_yaml_root.
        "_dataset_tags",
    }
)

# Internal keys stamped in by the loader rather than written by a wrangler.
# Excluded from the "recognized keys" list in the unknown-key warning so we
# don't advertise them as things to type into a config.yaml.
_INTERNAL_TABLE_KEYS: frozenset[str] = frozenset(
    {"_publication", "_deploy_to", "_dataset", "_dataset_tags"}
)


# Color-scale metric ids an expanded table may declare (`overview_matrix_metric`).
# The scale definitions (colors, kind, default domain) live in the web
# color-scale registry — this is only the id allowlist so config typos fail loud.
# `neglog_p` / `neglog_q` are inferred by default for p/fdr-based tables; the two
# effect-style metrics must be declared explicitly (their source columns aren't
# p-values).
_OVERVIEW_MATRIX_METRICS: frozenset[str] = frozenset(
    {"neglog_p", "neglog_q", "signed_neglog_p", "activity_ratio"}
)


@dataclass
class PublicationInfo:
    """A dataset's `publication:` block, parsed once for every consumer (the
    per-table copy on TableToProcessConfig, and link-only papers, #242)."""

    title: str | None = None
    authors: list[str] = field(default_factory=list)
    year: int | None = None
    journal: str | None = None
    doi: str | None = None
    pmid: str | None = None
    sspsygene_grants: list[str] = field(default_factory=list)

    @property
    def first_author(self) -> str | None:
        return self.authors[0] if self.authors else None

    @property
    def last_author(self) -> str | None:
        return self.authors[-1] if self.authors else None

    @property
    def author_count(self) -> int | None:
        return len(self.authors) if self.authors else None

    @classmethod
    def from_yaml(cls, publication: dict[str, Any]) -> "PublicationInfo":
        raw_authors = publication.get("authors", [])
        authors = list(raw_authors) if isinstance(raw_authors, list) else []
        year_val = publication.get("year")
        year: int | None
        try:
            year = int(year_val) if year_val is not None else None
        except (TypeError, ValueError):
            year = None
        raw_grants = publication.get("sspsygene_grants", [])
        grants = [str(g) for g in raw_grants] if isinstance(raw_grants, list) else []
        return cls(
            title=publication.get("title"),
            authors=authors,
            year=year,
            journal=publication.get("journal"),
            doi=publication.get("doi"),
            pmid=publication.get("pmid"),
            sspsygene_grants=grants,
        )


@dataclass(frozen=True)
class SignificantOnly:
    """A table whose source published only its significant rows.

    Such a table can't say "measured, not significant" — every unreported
    (perturbation, readout) pair looks like "not measured". For a pooled screen
    the tested universe can still be inferred: all perturbations are read out
    on the same transcriptomes, so a readout reported as a hit for *any*
    perturbation in a context (e.g. a cell type) was measured for every
    perturbation tested in that context.

    - `context_columns`: columns that define "the same screen" (normalized
      names, e.g. ``["cell_type"]``). Empty = the whole table is one context.
    - `tested_perturbations`: perturbed-column values of the full perturbation
      library, from the paper's methods/supplement. Perturbations with no
      reported row at all are otherwise invisible; listed ones are assumed
      tested in every context (their per-context cell counts are unknown).
      Values already present in the table may be listed too.
    """

    context_columns: list[str] = field(default_factory=list)
    tested_perturbations: list[str] = field(default_factory=list)

    _KEYS = frozenset({"context_columns", "tested_perturbations"})

    @classmethod
    def from_yaml(cls, raw: Any, *, table_name: str) -> "SignificantOnly | None":
        if raw is None or raw is False:
            return None
        if raw is True:
            return cls()
        if not isinstance(raw, dict):
            raise ValueError(
                f"table {table_name}: significant_only must be a mapping "
                f"(context_columns / tested_perturbations) or true; got "
                f"{type(raw).__name__}"
            )
        unknown = set(raw) - cls._KEYS
        if unknown:
            raise ValueError(
                f"table {table_name}: unknown significant_only key(s) "
                f"{sorted(unknown)}; expected {sorted(cls._KEYS)}"
            )
        contexts = raw.get("context_columns") or []
        if isinstance(contexts, str):
            contexts = [contexts]
        tested = raw.get("tested_perturbations") or []
        if not isinstance(tested, list):
            raise ValueError(
                f"table {table_name}: significant_only.tested_perturbations must "
                f"be a list of perturbed-column values"
            )
        return cls(
            context_columns=[normalize_column_name(str(c)) for c in contexts],
            tested_perturbations=[str(v).strip() for v in tested if str(v).strip()],
        )

    def to_json(self) -> str:
        return json.dumps(
            {
                "context_columns": self.context_columns,
                "tested_perturbations": self.tested_perturbations,
            }
        )


@dataclass
class TableToProcessConfig:
    table: str
    description: str
    in_path: Path
    gene_mappings: list[GeneMapping]
    separator: str
    short_label: str | None = None
    medium_label: str | None = None
    long_label: str | None = None
    links: list[DatasetLink] = field(default_factory=list)
    categories: list[str] = field(default_factory=list)
    source: str | None = None
    assay: list[str] = field(default_factory=list)
    condition: list[str] = field(default_factory=list)
    field_labels: dict[str, str] = field(default_factory=dict)
    # Per-table whole-column header overrides (#210): normalized column name ->
    # display header. Distinct from field_labels (the "?" tooltip). No global
    # base merge — the global acronym map is per-token, applied at load time.
    column_labels: dict[str, str] = field(default_factory=dict)
    # Optional explicit left-to-right column order (#240): normalized column
    # names that come first, in this order; every unlisted column follows in its
    # default position. See order_display_columns.
    column_order: list[str] = field(default_factory=list)
    organism: str | None = None
    organism_key: list[str] = field(default_factory=list)
    pvalue_column: str | None = None
    fdr_column: str | None = None
    effect_column: str | None = None
    # Whether this table's p-values feed the cross-study meta-analysis
    # (/most-significant). Default True. Set `meta_analysis: false` in the YAML
    # to keep the dataset fully browsable while excluding it from the combined
    # p-values — e.g. for tables whose p-values aren't comparable disease-DEG
    # evidence (Seurat cluster-marker tables, see #187). When excluded, record
    # the reason in `why_excluded_from_meta_analysis` so it's self-documenting.
    meta_analysis: bool = True
    why_excluded_from_meta_analysis: str | None = None
    # Whether this table is a source for the collated cross-modality overview
    # matrix (psypheno #212, "red table"). Opt-in: default False. Set
    # `overview_matrix: true` in the YAML on tables that are genuine consortium
    # perturbation experiments — a known gene was experimentally perturbed and a
    # modality readout exists (CRISPR(i) screens, Perturb-seq/-FISH, behavioral
    # assays, ASD-mutation organoid DE, …). Left False for curated/phenotype
    # annotation DBs (ClinVar/SFARI/MGI), GRN-inference networks (inferred, not
    # perturbed), and observational postmortem cohorts (no molecular diagnosis).
    # The /api/collated-matrix rows come only from labeled tables, so this is the
    # single, self-documenting allowlist — no name/category heuristics.
    #
    # A labeled table *expands* into one sub-column per readout: the column axis
    # (below) supplies the sub-columns, the perturbed-gene axis supplies the
    # matrix rows, and each cell carries the metric for that (perturbed gene,
    # readout) pair — for gene axes, -log10 of the most significant raw p-value,
    # where a target qualifies when it is FDR-significant across at least N
    # distinct perturbed-side groups. This used to be a second opt-in flag
    # (`overview_matrix_expand`, #222) layered on top, back when an unexpanded
    # modality rendered as a single status glyph; #213 deleted the status columns,
    # which left the bare flag a no-op, so the two were merged back into this one.
    overview_matrix: bool = False
    # The expansion column axis for a non-gene modality (psypheno #213). Exactly
    # one axis must resolve: the table's `target` gene mapping (gene columns), OR
    # `overview_matrix_phenotype_column` (LONG: a text column whose distinct
    # values are the columns — e.g. Behavioral_Parameter, subcluster), OR
    # `overview_matrix_phenotype_columns` (WIDE: a fixed list of value columns,
    # each one column — e.g. brain regions, behavior parameters). Stored
    # normalized to match the loaded table's column names.
    overview_matrix_phenotype_column: str | None = None
    overview_matrix_phenotype_columns: list[str] = field(default_factory=list)
    # Color-scale metric id (see `_OVERVIEW_MATRIX_METRICS`). None → inferred at
    # materialization (`neglog_p`, or `neglog_q` when only an FDR/qval exists).
    # Required explicitly for WIDE effect tables whose values aren't p-values.
    overview_matrix_metric: str | None = None
    # Optional [lo, hi] override of the metric's default color-scale domain.
    overview_matrix_metric_domain: list[float] | None = None
    # Set when the source publishes only its significant rows (see
    # `SignificantOnly`). Lets the overview matrix tell "tested, not
    # significant" apart from "not measured" by inferring the tested universe.
    significant_only: "SignificantOnly | None" = None
    # Phenotype column (wide) or value (long) -> term in PHENOTYPE_TERMS, so
    # columns from different papers pool in the by-readout view.
    overview_matrix_phenotype_terms: dict[str, str] = field(default_factory=dict)
    # The experiment behind this table, when it isn't unique to the dataset.
    # Tables sharing a value count as one study when studies are pooled, so data
    # reused across papers isn't counted as independent evidence.
    evidence_source: str | None = None
    # Columns naming a single-gene study's conditions (genotype, time point,
    # ...). The overview matrix can then show the study as one compact column
    # per condition (significant readouts in that condition) instead of one
    # column per readout gene.
    overview_matrix_condition_columns: list[str] = field(default_factory=list)
    publication_title: str | None = None
    publication_first_author: str | None = None
    publication_last_author: str | None = None
    publication_author_count: int | None = None
    publication_authors: list[str] = field(default_factory=list)
    publication_year: int | None = None
    publication_journal: str | None = None
    publication_doi: str | None = None
    publication_pmid: str | None = None
    publication_sspsygene_grants: list[str] = field(default_factory=list)
    changelog: list[dict[str, str]] = field(default_factory=list)
    # The dataset directory name this table was defined in (data/datasets/<name>),
    # stamped in from the config.yaml's location (#225). Nothing else in a table
    # config carries it, which is why central_gene.dataset_names historically
    # holds *table* names.
    dataset: str = ""
    # Which site instances this table's dataset may be served on — the dataset's
    # `deployTo:` list, normalized to INSTANCE_ORDER (#225). Mandatory in the
    # YAML and validated there; the empty default exists only so the dataclass
    # field ordering works, and __post_init__ rejects it.
    deploy_to: frozenset[str] = frozenset()
    # Effective dataset tags (model system / anatomy / stage): the dataset's
    # top-level values with this table's overrides applied (dataset_tags.py).
    tags: DatasetTags = field(default_factory=DatasetTags)
    # Explicit classification of the study design (when the default
    # experiment_type / model_system heuristic does not apply) and optional
    # explanation when a `perturbed` gene mapping does not represent an
    # experimental perturbation (e.g. an inferred GRN regulator).
    study_kind: str | None = None
    not_perturbed_reason: str | None = None

    # short_label is a code/link identifier: lowercase letters, digits, underscores only
    _SHORT_LABEL_RE = re.compile(r"^[a-z0-9_]+$")

    def __post_init__(self):
        # Belt-and-braces (#225): config.py validates deployTo per config.yaml
        # with a message naming the file, but nothing may construct a table with
        # no declared destination — an undeclared table is one that could be
        # promoted anywhere.
        if not self.deploy_to:
            raise ValueError(
                f"table {self.table}: no deploy_to — the dataset's config.yaml "
                f"must declare a top-level `deployTo` list including `dev`."
            )
        if not self.dataset:
            raise ValueError(
                f"table {self.table}: no dataset name — tables must be loaded "
                f"from a data/datasets/<name>/config.yaml."
            )
        if self.short_label is not None:
            if not self._SHORT_LABEL_RE.match(self.short_label):
                raise ValueError(
                    f"table {self.table}: short_label {self.short_label!r} contains "
                    f"disallowed characters. Only lowercase letters, digits, "
                    f"and underscores are allowed."
                )
        num_perturbed = sum(
            1 for gm in self.gene_mappings if gm.perturbed_or_target == "perturbed"
        )
        num_target = sum(
            1 for gm in self.gene_mappings if gm.perturbed_or_target == "target"
        )
        if num_perturbed > 1:
            raise ValueError(
                f"table {self.table}: A table cannot have more than one perturbed central gene conversion"
            )
        if num_target > 1:
            raise ValueError(
                f"table {self.table}: A table cannot have more than one target central gene conversion"
            )
        # A reason without an exclusion is almost certainly a mistake (the
        # author meant to also set meta_analysis: false). Flag it loudly.
        if self.why_excluded_from_meta_analysis and self.meta_analysis:
            raise ValueError(
                f"table {self.table}: why_excluded_from_meta_analysis is set but "
                f"meta_analysis is still true — set `meta_analysis: false` to "
                f"actually exclude it, or drop the reason."
            )
        # An expanded modality column is built from a column axis (the
        # sub-columns), the perturbed-gene axis (the matrix rows / significance
        # groups), and a metric/value. The column axis is exactly one of: a target
        # gene mapping (genes), a phenotype text column (LONG), or a list of
        # phenotype value columns (WIDE). Without a resolvable axis the
        # materializer would silently emit nothing, so fail loudly at config load.
        if self.overview_matrix:
            missing: list[str] = []
            if num_perturbed == 0:
                missing.append("a perturbed gene_mapping")

            axes = [
                ("a target gene_mapping", num_target > 0),
                ("overview_matrix_phenotype_column", bool(self.overview_matrix_phenotype_column)),
                ("overview_matrix_phenotype_columns", bool(self.overview_matrix_phenotype_columns)),
            ]
            n_axes = sum(1 for _, present in axes if present)
            wide = bool(self.overview_matrix_phenotype_columns)
            if n_axes == 0:
                missing.append(
                    "a column axis (a target gene_mapping, "
                    "overview_matrix_phenotype_column, or "
                    "overview_matrix_phenotype_columns)"
                )
            elif n_axes > 1:
                raise ValueError(
                    f"table {self.table}: overview_matrix needs exactly one "
                    f"column axis, but "
                    f"{', '.join(name for name, present in axes if present)} are all set."
                )

            # Gene/LONG-phenotype tables color from a p/fdr column (default metric
            # neglog_p / neglog_q). WIDE tables carry the value in the columns
            # themselves and must name the metric explicitly (they aren't p-values).
            if wide:
                if not self.overview_matrix_metric:
                    missing.append(
                        "overview_matrix_metric (required for "
                        "overview_matrix_phenotype_columns)"
                    )
            elif not self.pvalue_column and not self.fdr_column:
                missing.append("a pvalue_column or fdr_column")

            # A long table has no signed values to read, so it derives them.
            if (
                self.overview_matrix_phenotype_column
                and self.overview_matrix_metric == "signed_neglog_p"
            ):
                if not self.pvalue_column:
                    missing.append("a pvalue_column (for signed_neglog_p)")
                if not self.effect_column:
                    missing.append("an effect_column (for signed_neglog_p)")

            if self.overview_matrix_metric and (
                self.overview_matrix_metric not in _OVERVIEW_MATRIX_METRICS
            ):
                raise ValueError(
                    f"table {self.table}: overview_matrix_metric "
                    f"{self.overview_matrix_metric!r} is not one of "
                    f"{sorted(_OVERVIEW_MATRIX_METRICS)}."
                )
            if self.overview_matrix_metric_domain is not None and (
                len(self.overview_matrix_metric_domain) != 2
            ):
                raise ValueError(
                    f"table {self.table}: overview_matrix_metric_domain must be "
                    f"[lo, hi]; got {self.overview_matrix_metric_domain!r}."
                )
            if missing:
                raise ValueError(
                    f"table {self.table}: overview_matrix requires "
                    f"{', '.join(missing)}."
                )
        unknown_terms = sorted(
            set(self.overview_matrix_phenotype_terms.values()) - set(PHENOTYPE_TERMS)
        )
        if unknown_terms:
            raise ValueError(
                f"table {self.table}: overview_matrix_phenotype_terms uses "
                f"{unknown_terms}, which are not in PHENOTYPE_TERMS "
                f"(processing/overview_phenotypes.py)."
            )
        if self.overview_matrix_phenotype_terms and not (
            self.overview_matrix_phenotype_column
            or self.overview_matrix_phenotype_columns
        ):
            raise ValueError(
                f"table {self.table}: overview_matrix_phenotype_terms needs a "
                f"phenotype column axis."
            )
        if self.overview_matrix_condition_columns and (
            not self.overview_matrix
            or self.overview_matrix_phenotype_column
            or self.overview_matrix_phenotype_columns
        ):
            raise ValueError(
                f"table {self.table}: overview_matrix_condition_columns needs "
                f"overview_matrix: true and a gene (not phenotype) column axis."
            )
        if self.evidence_source is not None and not re.fullmatch(
            r"[a-z0-9_]+", self.evidence_source
        ):
            raise ValueError(
                f"table {self.table}: evidence_source must be lowercase letters, "
                f"digits and underscores; got {self.evidence_source!r}."
            )
        if self.significant_only is not None:
            if num_perturbed == 0 or num_target == 0:
                raise ValueError(
                    f"table {self.table}: significant_only needs both a perturbed "
                    f"and a target gene_mapping — the tested universe is inferred "
                    f"per (perturbation, readout gene) pair."
                )
            if not (self.fdr_column or self.pvalue_column):
                raise ValueError(
                    f"table {self.table}: significant_only needs a fdr_column or "
                    f"pvalue_column."
                )
        if self.study_kind is not None and (
            not isinstance(self.study_kind, str) or self.study_kind not in STUDY_KINDS
        ):
            raise ValueError(
                f"table {self.table}: study_kind {self.study_kind!r} is not one of "
                f"{', '.join(STUDY_KINDS)}."
            )
        if self.not_perturbed_reason is not None and (
            not isinstance(self.not_perturbed_reason, str)
            or not self.not_perturbed_reason.strip()
        ):
            raise ValueError(
                f"table {self.table}: not_perturbed_reason must be a non-empty "
                f"string; got {self.not_perturbed_reason!r}."
            )

    @classmethod
    def from_json(
        cls,
        json_data: dict[str, Any],
        base_dir: Path,
        global_field_labels: dict[str, str] | None = None,
    ) -> "TableToProcessConfig":
        unknown = set(json_data.keys()) - _KNOWN_TABLE_KEYS
        if unknown:
            table_name = json_data.get("table", "<unknown>")
            logger.warning(
                "table %s: unknown YAML key(s) %s — typo? Recognized keys: %s",
                table_name,
                sorted(unknown),
                sorted(_KNOWN_TABLE_KEYS - _INTERNAL_TABLE_KEYS),
            )
        publication: dict[str, Any] = (
            json_data.get("_publication") or json_data.get("publication") or {}
        )
        # Stamped in by TablesConfig.from_yaml_root; validated there against
        # INSTANCE_ORDER with the offending config.yaml path in the message.
        deploy_to = frozenset(json_data.get("_deploy_to") or ())
        dataset = str(json_data.get("_dataset") or "")
        tags = resolve_table_tags(
            json_data.get("_dataset_tags") or {},
            json_data,
            context=f"table {json_data.get('table', '<unknown>')}",
            normalize_column=normalize_column_name,
        )
        pub = PublicationInfo.from_yaml(publication)
        authors = pub.authors
        first_author = pub.first_author
        last_author = pub.last_author
        author_count = pub.author_count
        year_int = pub.year
        sspsygene_grants = pub.sspsygene_grants

        # Assay: normalize string to list
        raw_assay = json_data.get("assay", [])
        if isinstance(raw_assay, str):
            assay = [raw_assay]
        else:
            assay = list(raw_assay)

        # Condition: normalize string to list
        raw_disease = json_data.get("condition", [])
        if isinstance(raw_disease, str):
            condition = [raw_disease]
        else:
            condition = list(raw_disease)

        # Organism key: controlled vocabulary (e.g. "human", "mouse"); separate
        # from the free-form `organism` description. Normalize string to list.
        raw_organism_key = json_data.get("organism_key", [])
        if isinstance(raw_organism_key, str):
            organism_key = [raw_organism_key]
        else:
            organism_key = list(raw_organism_key)

        # Field labels: merge global defaults with per-table overrides
        # Keys are normalized (lowercased, sanitized) to match column names
        table_name = json_data["table"]
        merged_field_labels = normalize_field_labels(
            global_field_labels or {},
            context=f"global config for table {table_name}",
        )
        merged_field_labels.update(
            normalize_field_labels(
                json_data.get("fieldLabels", {}),
                context=f"table {table_name}",
            )
        )

        # Column labels: per-table whole-column header overrides (#210). Keys
        # are normalized to match SQL column names. Unlike field labels there is
        # no global base to merge — the global acronym handling is per-token
        # (columnHeaderTokens), applied later at load time.
        column_labels = normalize_field_labels(
            json_data.get("columnLabels", {}),
            context=f"table {table_name}",
            label_kind="columnLabels",
        )

        # Column order override (#240). Names are normalized like every other
        # column reference; existence is checked at load time, once the data's
        # columns are known (order_display_columns).
        raw_column_order = json_data.get("columnOrder") or []
        if not isinstance(raw_column_order, list) or not all(
            isinstance(c, str) for c in raw_column_order
        ):
            raise ValueError(
                f"table {table_name}: columnOrder must be a list of column names"
            )
        column_order = [normalize_column_name(c) for c in raw_column_order]
        duplicated = sorted({c for c in column_order if column_order.count(c) > 1})
        if duplicated:
            raise ValueError(
                f"table {table_name}: columnOrder lists {duplicated} more than once"
            )

        # P-value and FDR column names: normalize to match SQL column names.
        # Accepts a single string or a list of strings in config YAML.
        # Stored as comma-separated string internally.
        raw_pvalue_col = json_data.get("pvalue_column")
        if isinstance(raw_pvalue_col, list):
            pvalue_column = (
                ",".join(normalize_column_name(c) for c in raw_pvalue_col) or None
            )
        elif raw_pvalue_col:
            pvalue_column = normalize_column_name(raw_pvalue_col)
        else:
            pvalue_column = None

        raw_fdr_col = json_data.get("fdr_column")
        if isinstance(raw_fdr_col, list):
            fdr_column = ",".join(normalize_column_name(c) for c in raw_fdr_col) or None
        elif raw_fdr_col:
            fdr_column = normalize_column_name(raw_fdr_col)
        else:
            fdr_column = None

        raw_effect_col = json_data.get("effect_column")
        effect_column = (
            normalize_column_name(raw_effect_col) if raw_effect_col else None
        )

        # Meta-analysis inclusion flag (#187). Defaults to True; only an explicit
        # `meta_analysis: false` excludes the table from the combined p-values.
        meta_analysis = bool(json_data.get("meta_analysis", True))
        why_excluded = json_data.get("why_excluded_from_meta_analysis")
        if why_excluded is not None and not isinstance(why_excluded, str):
            raise ValueError(
                f"table {table_name}: why_excluded_from_meta_analysis must be a "
                f"string; got {type(why_excluded).__name__}"
            )

        # Overview-matrix inclusion flag (#212). Opt-in; defaults to False.
        overview_matrix = bool(json_data.get("overview_matrix", False))
        # Expanded-modality flag (#222). Opt-in on top of overview_matrix.
        # Non-gene expansion axis (#213). Phenotype column names are stored
        # normalized so they match the loaded table's DB column names; their raw
        # form is recovered for display from fieldLabels / prettified at render.
        raw_phenotype_col = json_data.get("overview_matrix_phenotype_column")
        overview_matrix_phenotype_column = (
            normalize_column_name(raw_phenotype_col) if raw_phenotype_col else None
        )
        # Kept RAW (not normalized): the wide-axis materializer normalizes each
        # to read the loaded DB column but uses the raw name as the short column
        # header label (e.g. "Optic Tectum", "ActivityD").
        overview_matrix_phenotype_columns = [
            str(c) for c in (json_data.get("overview_matrix_phenotype_columns") or [])
        ]
        overview_matrix_metric = json_data.get("overview_matrix_metric")
        significant_only = SignificantOnly.from_yaml(
            json_data.get("significant_only"), table_name=json_data.get("table", "?")
        )
        raw_metric_domain = json_data.get("overview_matrix_metric_domain")
        overview_matrix_metric_domain = (
            [float(v) for v in raw_metric_domain]
            if raw_metric_domain is not None
            else None
        )
        study_kind = json_data.get("study_kind")
        if study_kind is not None and (
            not isinstance(study_kind, str) or study_kind not in STUDY_KINDS
        ):
            raise ValueError(
                f"table {table_name}: study_kind {study_kind!r} is not one of "
                f"{', '.join(STUDY_KINDS)}."
            )
        raw_not_perturbed = json_data.get("not_perturbed_reason")
        if raw_not_perturbed is not None and (
            not isinstance(raw_not_perturbed, str) or not raw_not_perturbed.strip()
        ):
            raise ValueError(
                f"table {table_name}: not_perturbed_reason must be a non-empty "
                f"string; got {raw_not_perturbed!r}."
            )
        not_perturbed_reason = (
            raw_not_perturbed.strip() if raw_not_perturbed is not None else None
        )

        return cls(
            table=json_data["table"],
            description=json_data["description"],
            in_path=base_dir / json_data["in_path"],
            gene_mappings=[
                GeneMapping.from_json(gene_mapping)
                for gene_mapping in json_data["gene_mappings"]
            ],
            separator=json_data["separator"] if "separator" in json_data else "\t",
            short_label=json_data.get("shortLabel"),
            medium_label=json_data.get("mediumLabel"),
            long_label=json_data.get("longLabel"),
            links=[
                DatasetLink.from_yaml(entry, table_name=json_data["table"])
                for entry in json_data.get("links", []) or []
            ],
            categories=list(json_data.get("categories", [])),
            source=json_data.get("source"),
            assay=assay,
            condition=condition,
            field_labels=merged_field_labels,
            column_labels=column_labels,
            column_order=column_order,
            organism=json_data.get("organism"),
            organism_key=organism_key,
            pvalue_column=pvalue_column,
            fdr_column=fdr_column,
            effect_column=effect_column,
            meta_analysis=meta_analysis,
            why_excluded_from_meta_analysis=why_excluded,
            overview_matrix=overview_matrix,
            overview_matrix_phenotype_column=overview_matrix_phenotype_column,
            overview_matrix_phenotype_columns=overview_matrix_phenotype_columns,
            overview_matrix_metric=overview_matrix_metric,
            overview_matrix_metric_domain=overview_matrix_metric_domain,
            significant_only=significant_only,
            evidence_source=json_data.get("evidence_source"),
            overview_matrix_condition_columns=[
                normalize_column_name(c)
                for c in (json_data.get("overview_matrix_condition_columns") or [])
            ],
            overview_matrix_phenotype_terms={
                str(k): str(v)
                for k, v in (
                    json_data.get("overview_matrix_phenotype_terms") or {}
                ).items()
            },
            publication_title=publication.get("title"),
            publication_first_author=first_author,
            publication_last_author=last_author,
            publication_author_count=author_count,
            publication_authors=authors,
            publication_year=year_int,
            publication_journal=publication.get("journal"),
            publication_doi=publication.get("doi"),
            publication_pmid=publication.get("pmid"),
            publication_sspsygene_grants=sspsygene_grants,
            changelog=list(json_data.get("changelog", [])),
            dataset=dataset,
            deploy_to=deploy_to,
            tags=tags,
            study_kind=study_kind,
            not_perturbed_reason=not_perturbed_reason,
        )

    def load_data_table(
        self,
        *,
        test_central_gene_ids: set[int] | None = None,
        central_gene_table: "CentralGeneTable | None" = None,
    ) -> DataLoadResult:
        from processing.types.table_loader import load_table_data

        return load_table_data(
            self,
            test_central_gene_ids=test_central_gene_ids,
            central_gene_table=central_gene_table,
        )
