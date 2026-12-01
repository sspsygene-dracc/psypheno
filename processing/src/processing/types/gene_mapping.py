import logging
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

import click
import pandas as pd

from processing.central_gene_table import get_central_gene_table
from processing.preprocessing.helpers import (
    NON_SYMBOL_CATEGORIES,
    is_non_symbol_identifier,
)
from processing.types.link_table import LinkTable, PerturbedOrTarget

if TYPE_CHECKING:
    from processing.central_gene_table import CentralGeneTable

logger = logging.getLogger(__name__)

_KNOWN_NON_RESOLVING_KEYS = {
    "control_values",
    "record_values",
    "record_patterns",
}

# Retired in the #19 / drop-values-removal work — moved out of config.yaml so
# nothing is silently dropped at load-db time. Migration paths:
#   drop_values → control_values: (perturbation controls), record_values:
#     (unrecognized predicted genes still worth a stub), or .filter_rows()
#     in preprocess.py (placeholders / true row drops, recorded in
#     preprocessing.yaml).
#   drop_patterns → record_patterns: in nearly every case; if the dataset
#     truly wants those rows gone, use .filter_rows() in preprocess.py.
_RETIRED_NON_RESOLVING_KEYS = {"drop_values", "drop_patterns"}

_RETIRED_GENE_MAPPING_KEYS = {"ignore_missing", "replace", "to_upper"}


@dataclass
class NonResolving:
    """Per-mapping policy for values that don't resolve to a known symbol.

    Each bucket has explicit semantics:

      control_values
        Perturbation control labels (`NonTarget1`, `SafeTarget`, `GFP`,
        `Control_ST`, etc.). Create a `central_gene` entry with
        `kind='control'`, link the row, but ensure per-gene aggregates
        (volcano backgrounds, FDR meta-analysis, gene browser) filter
        these out. Searchable via the autocomplete (and the `control`
        keyword surfaces all of them at once).

      record_values / record_patterns
        Create a `manually_added=1` central_gene stub (with
        `kind='gene'`) and link the row; do NOT warn. Use for
        retired-but-still-meaningful symbols (`SGK494`, `GATD3B`) and
        pattern categories that legitimately belong in central_gene but
        cannot be auto-resolved.

    Anything matching `is_non_symbol_identifier` (ENSG / ENSMUSG /
    contig / gencode_clone / genbank_accession / rna_family) is also
    auto-recorded — the warning would just be noise for known
    non-symbol shapes. The explicit `record_patterns` field is now
    redundant for those built-in categories but kept for backwards
    compatibility.

    Anything not matched here falls through to the strict default:
    WARN + create stub + link.
    """

    control_values: frozenset[str] = field(default_factory=frozenset)
    record_values: frozenset[str] = field(default_factory=frozenset)
    record_patterns: tuple[str, ...] = field(default_factory=tuple)

    def __post_init__(self):
        for category in self.record_patterns:
            if category not in NON_SYMBOL_CATEGORIES:
                raise ValueError(
                    f"Unknown non_resolving pattern category: {category!r}. "
                    f"Valid categories: {sorted(NON_SYMBOL_CATEGORIES)}"
                )
        overlap = self.control_values & self.record_values
        if overlap:
            raise ValueError(
                f"non_resolving: values appear in both control_values and "
                f"record_values: {sorted(overlap)}"
            )

    @classmethod
    def from_json(cls, json_data: dict[str, Any]) -> "NonResolving":
        retired = set(json_data.keys()) & _RETIRED_NON_RESOLVING_KEYS
        if retired:
            raise ValueError(
                f"non_resolving: key(s) {sorted(retired)} are no longer "
                "supported. Migration paths: drop_values → control_values "
                "(perturbation controls), record_values (predicted genes "
                "you want kept as stubs), or .filter_rows() in preprocess.py "
                "(placeholders / true row drops, tracked in "
                "preprocessing.yaml). drop_patterns → record_patterns or "
                ".filter_rows() — see docs/wrangler_gene_cleanup.md."
            )
        unknown = set(json_data.keys()) - _KNOWN_NON_RESOLVING_KEYS
        if unknown:
            raise ValueError(
                f"non_resolving: unknown key(s) {sorted(unknown)}. "
                f"Recognized keys: {sorted(_KNOWN_NON_RESOLVING_KEYS)}"
            )
        return cls(
            control_values=frozenset(json_data.get("control_values") or []),
            record_values=frozenset(json_data.get("record_values") or []),
            record_patterns=tuple(json_data.get("record_patterns") or []),
        )

    def classify(
        self, gene_val: str
    ) -> Literal["control", "record", "fallback"]:
        if gene_val in self.control_values:
            return "control"
        if gene_val in self.record_values:
            return "record"
        # Built-in non-symbol shapes (ENSG, contig, gencode_clone,
        # rna_family, genbank_accession) auto-record so load-db doesn't
        # spam warnings about values it already knows aren't symbols.
        if is_non_symbol_identifier(gene_val) is not None:
            return "record"
        # Legacy explicit record_patterns — redundant given the
        # is_non_symbol_identifier check above (they're the same
        # categories) but kept for backwards-compatible config parsing.
        for category in self.record_patterns:
            if NON_SYMBOL_CATEGORIES[category](gene_val):
                return "record"
        return "fallback"


@dataclass
class GeneMapping:
    # Exactly one of `column_name` / `constant_value` is set. `column_name`
    # reads the gene per row from that column (the usual case). `constant_value`
    # (#212) declares an *implicit* gene that applies to every row of the table
    # — for experiments where the perturbed gene is a property of the whole table
    # rather than a per-row value (e.g. a single-gene-KO RNA-seq). Every row then
    # links to that constant gene, so the whole readout is attributed to it. Set
    # `multi_gene_separator` to declare a fixed panel (e.g. "GENEA,GENEB").
    column_name: str | None
    species: Literal["human", "mouse"]
    link_table_name: str
    perturbed_or_target: PerturbedOrTarget
    ignore_empty: bool = False
    multi_gene_separator: str | None = None
    non_resolving: NonResolving = field(default_factory=NonResolving)
    constant_value: str | None = None

    def __post_init__(self):
        if self.species not in ["human", "mouse"]:
            raise ValueError(f"Invalid species: {self.species}")
        if self.perturbed_or_target not in ("perturbed", "target"):
            raise ValueError(
                f"Invalid perturbed_or_target: {self.perturbed_or_target!r} "
                f"(must be 'perturbed' or 'target')"
            )
        has_column = self.column_name is not None
        has_constant = self.constant_value is not None
        if has_column == has_constant:
            raise ValueError(
                "Gene mapping must set exactly one of 'column_name' or "
                f"'constant_value' (got column_name={self.column_name!r}, "
                f"constant_value={self.constant_value!r})"
            )

    @classmethod
    def from_json(cls, json_data: dict[str, Any]) -> "GeneMapping":
        if "is_perturbed" in json_data or "is_target" in json_data:
            raise ValueError(
                f"Gene mapping for column {json_data.get('column_name')!r}: "
                "legacy fields 'is_perturbed'/'is_target' are no longer supported. "
                "Replace with a single 'perturbed_or_target: perturbed|target' field."
            )
        if "perturbed_or_target" not in json_data:
            raise ValueError(
                f"Gene mapping for column {json_data.get('column_name')!r}: "
                "missing required field 'perturbed_or_target' (must be "
                "'perturbed' or 'target')."
            )

        column_name = json_data.get("column_name")
        constant_value = json_data.get("constant_value")
        if (column_name is None) == (constant_value is None):
            raise ValueError(
                f"Gene mapping for link_table {json_data.get('link_table_name')!r}: "
                "set exactly one of 'column_name' (per-row gene column) or "
                "'constant_value' (implicit whole-table perturbed gene, #212)."
            )

        retired = _RETIRED_GENE_MAPPING_KEYS & json_data.keys()
        if retired:
            raise ValueError(
                f"Gene mapping for column {column_name!r}: key(s) {sorted(retired)} "
                "are no longer supported. Migrate to the new 'non_resolving:' "
                "block (drop_values / drop_patterns / record_values / "
                "record_patterns), and move replace/to_upper substitutions into "
                "preprocess.py via clean_gene_column(manual_aliases=...) or a "
                "trivial pandas op."
            )

        non_resolving_block = json_data.get("non_resolving")
        if non_resolving_block is not None:
            non_resolving = NonResolving.from_json(non_resolving_block)
        else:
            non_resolving = NonResolving()

        return cls(
            column_name=column_name,
            species=json_data["species"],
            link_table_name=json_data["link_table_name"],
            perturbed_or_target=json_data["perturbed_or_target"],
            ignore_empty=bool(json_data.get("ignore_empty", False)),
            multi_gene_separator=json_data.get("multi_gene_separator"),
            non_resolving=non_resolving,
            constant_value=constant_value,
        )

    def resolve_to_central_gene_table(
        self,
        primary_table_name: str,
        data: pd.DataFrame,
        in_path: Path,
        central_gene_table: "CentralGeneTable | None" = None,
    ) -> LinkTable:
        assert "id" in data.columns, "id column not found in data"
        id_column: list[int] = data["id"].tolist()
        if self.constant_value is not None:
            # Implicit whole-table perturbation (#212): every row links to the
            # same declared gene(s). No source column is read.
            in_column: list[str] = [self.constant_value] * len(id_column)
        else:
            assert (
                self.column_name in data.columns
            ), f"table {primary_table_name}, column {self.column_name} not found in data columns {data.columns.tolist()}"
            in_column = data[self.column_name].tolist()
        total_rows = len(id_column)
        data_id_to_central_gene_id: list[tuple[int, int | None]] = []
        table = (
            central_gene_table
            if central_gene_table is not None
            else get_central_gene_table()
        )
        species_map = table.get_species_map(
            species=self.species,
        )
        affected_row_ids: set[int] = set()
        unresolvable_counts: Counter[str] = Counter()
        # Once a fallback stub is created, repeat occurrences of the same
        # value resolve via species_map. Track the set of fallback-origin
        # values so we still count those rows as affected.
        fallback_values: set[str] = set()
        # Per-disposition occurrence counts (resolutions, not rows — a
        # multi_gene_separator row can contribute several). Logged at
        # INFO so users see what each column did, not just what failed.
        n_recognized = 0
        n_reference = 0
        n_recorded = 0
        n_control = 0
        n_fallback = 0
        n_empty = 0
        for row_id, elem in zip(id_column, in_column, strict=True):
            if self.ignore_empty and (pd.isna(elem) or not elem):
                data_id_to_central_gene_id.append((row_id, None))
                n_empty += 1
                continue

            if self.multi_gene_separator:
                gene_values = [
                    g.strip()
                    for g in str(elem).split(self.multi_gene_separator)
                    if g.strip()
                ]
            else:
                gene_values = [elem]

            for gene_val in gene_values:
                if gene_val in species_map:
                    if gene_val in fallback_values:
                        affected_row_ids.add(row_id)
                        unresolvable_counts[gene_val] += 1
                        n_fallback += 1
                    else:
                        n_recognized += 1
                    for entry in species_map[gene_val]:
                        data_id_to_central_gene_id.append((row_id, entry.row_id))
                        entry.add_used_name(
                            species=self.species,
                            name=gene_val,
                            dataset_name=primary_table_name,
                        )
                    continue

                # A locus GENCODE / NCBI names but HGNC doesn't (an unnamed
                # lncRNA, a LOC placeholder). It gets a real entry keyed by its
                # ENSG / GeneID, shared with any other dataset naming it, and
                # not a per-dataset stub. Human only, and only ever reached
                # when the value resolved against nothing else.
                if self.species == "human":
                    ref_entry = table.add_reference_entry(
                        gene_val, primary_table_name
                    )
                    if ref_entry is not None:
                        n_reference += 1
                        bucket = species_map.setdefault(gene_val, [])
                        if ref_entry not in bucket:
                            bucket.append(ref_entry)
                        data_id_to_central_gene_id.append((row_id, ref_entry.row_id))
                        continue

                disposition = self.non_resolving.classify(gene_val)

                if disposition == "fallback":
                    fallback_values.add(gene_val)
                    affected_row_ids.add(row_id)
                    unresolvable_counts[gene_val] += 1
                    n_fallback += 1
                elif disposition == "control":
                    n_control += 1
                else:  # "record" — auto-recorded non-symbol or explicit record_value
                    n_recorded += 1
                # All three dispositions create a stub and link the row.
                # Controls get kind='control' so per-gene aggregates can
                # filter them out; record/fallback stay as ordinary genes.
                kind = "control" if disposition == "control" else "gene"
                new_entry = table.add_species_entry(
                    species=self.species,
                    symbol=gene_val,
                    dataset=primary_table_name,
                    kind=kind,
                )
                species_map[gene_val] = [new_entry]
                data_id_to_central_gene_id.append((row_id, new_entry.row_id))

        self._log_resolution_summary(
            primary_table_name=primary_table_name,
            total_rows=total_rows,
            n_recognized=n_recognized,
            n_reference=n_reference,
            n_recorded=n_recorded,
            n_control=n_control,
            n_fallback=n_fallback,
            n_empty=n_empty,
        )

        if affected_row_ids:
            self._log_aggregate_unresolvable_warning(
                primary_table_name=primary_table_name,
                in_path=in_path,
                total_rows=total_rows,
                affected_row_ids=affected_row_ids,
                unresolvable_counts=unresolvable_counts,
            )

        link_table_full_name = primary_table_name + "__" + self.link_table_name
        return LinkTable(
            central_gene_table_links=data_id_to_central_gene_id,
            gene_column_name=self._source_label(),
            link_table_name=link_table_full_name,
            perturbed_or_target=self.perturbed_or_target,
        )

    def _source_label(self) -> str:
        """Human/meta label for the gene source: the column name, or a
        `constant(<value>)` token for implicit whole-table perturbations."""
        if self.column_name is not None:
            return self.column_name
        return f"constant({self.constant_value})"

    def _log_resolution_summary(
        self,
        *,
        primary_table_name: str,
        total_rows: int,
        n_recognized: int,
        n_reference: int,
        n_recorded: int,
        n_control: int,
        n_fallback: int,
        n_empty: int,
    ) -> None:
        """One INFO line per gene_mapping with the resolution breakdown.

        `recognized` = resolved via central_gene's existing symbol map
        (the happy path). `reference` = a GENCODE / NCBI locus HGNC does
        not name, given a real entry keyed by its ENSG / GeneID.
        `recorded` = auto-silenced non-symbol or
        explicit record_value (`is_non_symbol_identifier` match,
        record_values, record_patterns). `control` = perturbation
        control via control_values. `fallback` = unrecognized symbol
        candidate that produced a stub-with-warning (the only category
        that still emits a WARNING below).
        """
        parts = [f"recognized {n_recognized}"]
        if n_reference:
            parts.append(f"reference {n_reference}")
        if n_recorded:
            parts.append(f"recorded {n_recorded}")
        if n_control:
            parts.append(f"control {n_control}")
        if n_fallback:
            parts.append(f"unresolved {n_fallback}")
        if n_empty:
            parts.append(f"empty {n_empty}")
        logger.info(
            "  %s.%s [%s]: %d row(s) — %s",
            primary_table_name,
            self._source_label(),
            self.species,
            total_rows,
            " / ".join(parts),
        )

    def _log_aggregate_unresolvable_warning(
        self,
        *,
        primary_table_name: str,
        in_path: Path,
        total_rows: int,
        affected_row_ids: set[int],
        unresolvable_counts: Counter[str],
    ) -> None:
        n_affected = len(affected_row_ids)
        pct = (n_affected / total_rows) * 100 if total_rows else 0.0
        top = unresolvable_counts.most_common(10)
        sample = ", ".join(f"{val} (x{n})" for val, n in top)
        n_distinct = len(unresolvable_counts)
        more = "" if n_distinct <= 10 else f" (+{n_distinct - 10} more)"
        msg = (
            f"{primary_table_name}.{self._source_label()} ({in_path.name}): "
            f"{n_affected}/{total_rows} rows ({pct:.1f}%) had unresolvable "
            f"{self.species} gene values; stubs added. "
            f"Top values: {sample}{more}. "
            "Add to non_resolving.record_values/record_patterns to silence, "
            "or drop the rows in preprocess.py."
        )
        if pct > 3.0:
            msg = click.style(msg, fg="red", bold=True)
        logger.warning(msg)
