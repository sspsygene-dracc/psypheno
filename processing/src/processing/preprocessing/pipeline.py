"""Composable preprocessing pipeline + provenance tracker.

Per-dataset `preprocess.py` scripts compose a `Pipeline` of `Step`s that
read a raw input, clean it, and write the result. Every step records an
`ActionRecord` on a shared `Tracker`. At the end of `Pipeline.run()` the
tracker automatically emits a per-table sidecar
`<output>.preprocessing.yaml` next to the cleaned data file (#158); the
wrangler does not need an explicit `tracker.write(...)` call.

Typical use:

    tracker = Tracker()
    normalizer = GeneSymbolNormalizer.from_env()
    (
        Pipeline("Supp_1_all_cleaned.csv", tracker=tracker,
                 normalizer=normalizer)
        .read_csv("Supp_1_all.csv")
        .clean_gene("target_gene", species="human",
                    excel_demangle=True, strip_make_unique=True,
                    manual_aliases=MANUAL_ALIASES_HUMAN)
        .write_csv("Supp_1_all_cleaned.csv")
        .run()
    )
    # Sidecar Supp_1_all_cleaned.csv.preprocessing.yaml has been written.

One `Tracker` per dataset; one `Pipeline` per output table; multiple
pipelines share a tracker so global state stays coherent. For multi-sheet
patterns that pd.concat sub-pipelines into one output, use
`tracker.write_concat(output_path, inputs=[...], **summary)` to record
the concat and emit the sidecar in one call. See
`processing/preprocessing/steps.py` for the built-in step types.
"""

from __future__ import annotations

import shutil
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal, cast

import pandas as pd
import yaml

from processing.file_perms import chmod_if_owned, mkdir_group_writable
from processing.preprocessing.ensembl_index import EnsemblToSymbolMapper
from processing.preprocessing.gencode_clone_index import GencodeCloneIndex
from processing.preprocessing.symbol_index import GeneSymbolNormalizer, IdKind, Species

if TYPE_CHECKING:
    from processing.preprocessing.steps import Step


# Superset of manual aliases used across human datasets. Wranglers import
# this and (optionally) merge their own per-dataset additions on top.
MANUAL_ALIASES_HUMAN: dict[str, str] = {
    "NOV": "CCN3",
    "MUM1": "PWWP3A",
    "QARS": "QARS1",
    "SARS": "SARS1",
    "TAZ": "TAFAZZIN",
}


@dataclass
class ActionRecord:
    """One entry in the preprocessing provenance log."""

    step: str
    table: str | None = None
    summary: dict[str, Any] = field(default_factory=dict)


@dataclass
class Tracker:
    """Collects ActionRecords across all pipelines for a dataset.

    Each output table gets its own sidecar `<output>.preprocessing.yaml`
    written next to the cleaned data file. Auto-emitted by
    `Pipeline.run()` (last `WriteCsv` step), `copy_file()`, and
    `tracker.write_concat(...)`.
    """

    inputs: list[str] = field(default_factory=list)
    actions: list[ActionRecord] = field(default_factory=list)

    def record(self, step: str, *, table: str | None = None, **summary: Any) -> None:
        self.actions.append(ActionRecord(step=step, table=table, summary=summary))

    def note_input(self, path: str) -> None:
        if path not in self.inputs:
            self.inputs.append(path)

    def _actions_for(
        self,
        table_key: str,
        *,
        sub_table_prefix: str | None = None,
    ) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for rec in self.actions:
            if rec.table == table_key:
                entry: dict[str, Any] = {"step": rec.step}
                entry.update(rec.summary)
                out.append(entry)
            elif (
                sub_table_prefix is not None
                and rec.table is not None
                and rec.table.startswith(sub_table_prefix)
            ):
                entry = {"step": rec.step, "sheet": rec.table[len(sub_table_prefix) :]}
                entry.update(rec.summary)
                out.append(entry)
        return out

    def _derive_inputs(self, action_entries: list[dict[str, Any]]) -> list[str]:
        # Per-table inputs: prefer the read_csv source for this output; if
        # the pipeline started from_dataframe (no read_csv), fall back to
        # the dataset-wide inputs list.
        derived: list[str] = []
        for entry in action_entries:
            if entry.get("step") == "read_csv":
                src = entry.get("source")
                if isinstance(src, str) and src not in derived:
                    derived.append(src)
        if derived:
            return derived
        return list(self.inputs)

    def write_sidecar(
        self,
        output_path: str | Path,
        *,
        table_key: str | None = None,
        inputs: list[str] | None = None,
        sub_table_prefix: str | None = None,
    ) -> Path:
        """Emit `<output_path>.preprocessing.yaml` next to the data file.

        `table_key` defaults to `output_path.name` — the convention used
        by both `Pipeline` (where `Pipeline.name` matches the output
        basename) and the wrangler-facing `write_concat` helper. When
        `sub_table_prefix` is given, sub-pipeline actions whose `table`
        starts with that prefix are included alongside `table_key`'s own
        actions. Returns the sidecar path.
        """
        output_path = Path(output_path)
        key = table_key if table_key is not None else output_path.name
        action_entries = self._actions_for(key, sub_table_prefix=sub_table_prefix)
        resolved_inputs = inputs if inputs is not None else self._derive_inputs(action_entries)
        payload: dict[str, Any] = {
            "generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "output": output_path.name,
            "inputs": list(resolved_inputs),
            "actions": action_entries,
        }
        sidecar = output_path.parent / (output_path.name + ".preprocessing.yaml")
        mkdir_group_writable(sidecar.parent)
        with sidecar.open("w", encoding="utf-8") as f:
            yaml.safe_dump(
                payload,
                f,
                sort_keys=False,
                allow_unicode=True,
                width=100,
            )
        chmod_if_owned(sidecar, 0o664)
        return sidecar

    def write_concat(
        self,
        output_path: str | Path,
        *,
        inputs: list[str] | None = None,
        sub_table_prefix: str | None = None,
        **summary: Any,
    ) -> Path:
        """Record a `concat_and_write` action and emit a sidecar.

        Used by multi-sheet preprocess.py scripts (e.g.
        hsc-autism-organoid-m5) that build N sub-pipelines and pd.concat
        their outputs into one combined file. The wrangler calls this
        once after the manual `to_csv`; it tags the action with
        `output_path.name` and writes the sidecar in one shot.

        Passing `sub_table_prefix` (e.g. `f"{output_path.name}:"`) preserves
        all matching sub-pipeline actions in the emitted sidecar alongside
        `concat_and_write`.
        """
        output_path = Path(output_path)
        self.record(
            "concat_and_write",
            table=output_path.name,
            destination=output_path.name,
            **summary,
        )
        return self.write_sidecar(
            output_path,
            inputs=inputs,
            sub_table_prefix=sub_table_prefix,
        )


@dataclass
class Context:
    """Per-pipeline execution context handed to each Step.apply()."""

    tracker: Tracker
    table: str | None
    normalizer: GeneSymbolNormalizer | None
    ensembl_mapper: EnsemblToSymbolMapper | None
    gencode_clone_index: GencodeCloneIndex | None = None


class Pipeline:
    """A chain of `Step`s that produces one output table.

    Construct one Pipeline per output file. Multiple pipelines for the
    same dataset can share a Tracker; their actions all land in the same
    `preprocessing.yaml`.

    The auxiliary mappers (`ensembl_mapper`, `gencode_clone_index`) are
    auto-instantiated from `SSPSYGENE_DATA_DIR` lazily on first
    `clean_gene` if not explicitly supplied. Pass them in only to use a
    test fixture or a non-standard data directory; explicit `None`
    cannot be distinguished from "not supplied", so to truly disable a
    mapper either omit the corresponding `resolve_*` flag or set it to
    False on the per-call `clean_gene(...)`.
    """

    def __init__(
        self,
        name: str,
        *,
        tracker: Tracker,
        normalizer: GeneSymbolNormalizer | None = None,
        ensembl_mapper: EnsemblToSymbolMapper | None = None,
        gencode_clone_index: GencodeCloneIndex | None = None,
    ) -> None:
        self.name = name
        self.tracker = tracker
        self.normalizer = normalizer
        self._ensembl_mapper = ensembl_mapper
        self._gencode_clone_index = gencode_clone_index
        self._mappers_loaded = False
        self.steps: list[Step] = []

    def _ensure_mappers(self) -> None:
        """Lazily auto-instantiate aux mappers from SSPSYGENE_DATA_DIR.

        Idempotent: only the first call attempts construction. Failures
        (missing env var, missing files) leave the mapper as None and
        the corresponding resolver becomes a silent no-op at
        clean_gene_column time.
        """
        if self._mappers_loaded:
            return
        if self._ensembl_mapper is None:
            try:
                self._ensembl_mapper = EnsemblToSymbolMapper.from_env()
            except (RuntimeError, FileNotFoundError):
                pass
        if self._gencode_clone_index is None:
            try:
                self._gencode_clone_index = GencodeCloneIndex.from_env()
            except (RuntimeError, FileNotFoundError):
                pass
        self._mappers_loaded = True

    @property
    def ensembl_mapper(self) -> EnsemblToSymbolMapper | None:
        self._ensure_mappers()
        return self._ensembl_mapper

    @property
    def gencode_clone_index(self) -> GencodeCloneIndex | None:
        self._ensure_mappers()
        return self._gencode_clone_index

    def add(self, step: Step) -> Pipeline:
        self.steps.append(step)
        return self

    # --- Builder methods. Each delegates to a Step dataclass in
    # steps.py; the corresponding constructor signatures are mirrored
    # here so call-site type checking flags wrong arg shapes (vs the
    # previous `**kw: Any` / `predicate: Any` opacity).
    # ----------------------------------------------------------------

    def read_csv(
        self,
        path: str | Path,
        *,
        sep: str = ",",
        dtype: Any = str,
        **kw: Any,
    ) -> Pipeline:
        # `dtype` and `**kw` are pandas pass-throughs; pandas itself
        # accepts a wide Union (type / Mapping / extension dtype / None)
        # and doesn't expose a TypedDict for the rest of read_csv's
        # kwargs, so these stay `Any`.
        from processing.preprocessing.steps import ReadCsv

        return self.add(ReadCsv(path=Path(path), sep=sep, dtype=dtype, read_kw=kw))

    def from_dataframe(
        self,
        df: pd.DataFrame,
        *,
        label: str | None = None,
    ) -> Pipeline:
        from processing.preprocessing.steps import FromDataFrame

        return self.add(FromDataFrame(df=df, label=label))

    def read_tsv(
        self, path: str | Path, *, dtype: Any = str, **kw: Any
    ) -> Pipeline:
        return self.read_csv(path, sep="\t", dtype=dtype, **kw)

    def clean_gene(
        self,
        column: str,
        *,
        species: Species,
        resolve_hgnc_id: bool = True,
        excel_demangle: bool = True,
        strip_make_unique: bool = True,
        split_symbol_ensg: bool = True,
        normalize_mirbase: bool = True,
        manual_aliases: dict[str, str] | None = None,
        drop_non_symbols: bool = False,
        resolve_via_ensembl_map: bool = True,
        resolve_gencode_clone: bool = True,
        id_columns: dict[str, IdKind] | None = None,
    ) -> Pipeline:
        # Defaults mirror `clean_gene_column`'s opt-out behavior — call
        # sites override individual flags with `=False` when needed.
        from processing.preprocessing.steps import CleanGeneColumnStep

        return self.add(
            CleanGeneColumnStep(
                column=column,
                species=species,
                resolve_hgnc_id=resolve_hgnc_id,
                excel_demangle=excel_demangle,
                strip_make_unique=strip_make_unique,
                split_symbol_ensg=split_symbol_ensg,
                normalize_mirbase=normalize_mirbase,
                manual_aliases=manual_aliases,
                drop_non_symbols=drop_non_symbols,
                resolve_via_ensembl_map=resolve_via_ensembl_map,
                resolve_gencode_clone=resolve_gencode_clone,
                id_columns=id_columns,
            )
        )

    def dropna(self, columns: str | list[str]) -> Pipeline:
        from processing.preprocessing.steps import DropNa

        if isinstance(columns, str):
            columns = [columns]
        return self.add(DropNa(columns=list(columns)))

    def filter_rows(
        self,
        predicate: Callable[[pd.DataFrame], pd.Series],
        *,
        description: str,
    ) -> Pipeline:
        from processing.preprocessing.steps import FilterRows

        return self.add(FilterRows(predicate=predicate, description=description))

    def rename(self, mapping: dict[str, str]) -> Pipeline:
        from processing.preprocessing.steps import Rename

        return self.add(Rename(mapping=dict(mapping)))

    def reorder(self, columns: list[str]) -> Pipeline:
        from processing.preprocessing.steps import Reorder

        return self.add(Reorder(columns=list(columns)))

    def drop_columns(
        self,
        columns: str | list[str],
        *,
        errors: Literal["raise", "ignore"] = "raise",
    ) -> Pipeline:
        from processing.preprocessing.steps import DropColumns

        if isinstance(columns, str):
            columns = [columns]
        return self.add(DropColumns(columns=list(columns), errors=errors))

    def transform_column(
        self,
        column: str,
        func: Callable[[pd.Series], pd.Series],
        *,
        description: str,
    ) -> Pipeline:
        from processing.preprocessing.steps import TransformColumn

        return self.add(
            TransformColumn(column=column, func=func, description=description)
        )

    def split_column(
        self,
        source: str,
        new_col1: str,
        new_col2: str,
        *,
        sep: str,
    ) -> Pipeline:
        from processing.preprocessing.steps import SplitColumn

        return self.add(
            SplitColumn(
                source=source,
                new_col1=new_col1,
                new_col2=new_col2,
                sep=sep,
            )
        )

    def insert_column(
        self,
        name: str,
        value: Any,
        *,
        position: int | None = None,
    ) -> Pipeline:
        # `value` accepts scalar / list / Series / callable per
        # InsertColumn — the union is genuinely heterogeneous so
        # tightening below `Any` would just push casts onto callers.
        from processing.preprocessing.steps import InsertColumn

        return self.add(InsertColumn(column=name, value=value, position=position))

    def write_csv(self, path: str | Path, *, sep: str = ",") -> Pipeline:
        from processing.preprocessing.steps import WriteCsv

        return self.add(WriteCsv(path=Path(path), sep=sep))

    def write_tsv(self, path: str | Path) -> Pipeline:
        return self.write_csv(path, sep="\t")

    def run(self) -> pd.DataFrame:
        from processing.preprocessing.steps import WriteCsv

        ctx = Context(
            tracker=self.tracker,
            table=self.name,
            normalizer=self.normalizer,
            ensembl_mapper=self.ensembl_mapper,
            gencode_clone_index=self.gencode_clone_index,
        )
        df: pd.DataFrame | None = None
        for step in self.steps:
            df = step.apply(df, ctx)
        if df is None:
            raise ValueError(
                f"Pipeline {self.name!r} ended without a DataFrame — did you "
                "forget a read_*/write_* step?"
            )
        # Auto-emit the per-output sidecar based on the last WriteCsv. A
        # pipeline without a write step (rare; only the hsc-asd sub-
        # pipelines do this) skips emission — its caller handles the
        # eventual aggregate via tracker.write_concat.
        for step in reversed(self.steps):
            if isinstance(step, WriteCsv):
                self.tracker.write_sidecar(step.path, table_key=self.name)
                break
        return df

    @classmethod
    def concat_sheets(
        cls,
        output_path: str | Path,
        *,
        tracker: Tracker,
        sheets: Iterable[tuple[str, pd.DataFrame]] | Mapping[str, pd.DataFrame],
        build: Callable[[Pipeline, str], Pipeline],
        inputs: list[str] | None = None,
        normalizer: GeneSymbolNormalizer | None = None,
        ensembl_mapper: EnsemblToSymbolMapper | None = None,
        gencode_clone_index: GencodeCloneIndex | None = None,
        sep: str = "\t",
        post_concat: Callable[[Pipeline], Pipeline] | None = None,
    ) -> pd.DataFrame:
        """Run one sub-pipeline per sheet, concatenate, and write output + sidecar."""
        from processing.preprocessing.steps import WriteCsv

        out_path = Path(output_path)
        sub_prefix = f"{out_path.name}:"
        if isinstance(sheets, Mapping):
            sheet_items = list(cast(Mapping[str, pd.DataFrame], sheets).items())
        else:
            sheet_items = list(cast(Iterable[tuple[str, pd.DataFrame]], sheets))
        if not sheet_items:
            raise ValueError(
                f"Pipeline.concat_sheets({out_path.name!r}): sheets must not be empty"
            )

        if inputs is not None:
            for inp in inputs:
                tracker.note_input(inp)

        frames: list[pd.DataFrame] = []
        sheet_keys: list[str] = []
        for sheet_key, sheet_df in sheet_items:
            sub_pipe = cls(
                f"{sub_prefix}{sheet_key}",
                tracker=tracker,
                normalizer=normalizer,
                ensembl_mapper=ensembl_mapper,
                gencode_clone_index=gencode_clone_index,
            ).from_dataframe(sheet_df, label=f"sheet={sheet_key}")
            sub_pipe = build(sub_pipe, sheet_key)
            frames.append(sub_pipe.run())
            sheet_keys.append(sheet_key)

        combined = pd.concat(frames, ignore_index=True)

        if post_concat is not None:
            post_pipe = cls(
                out_path.name,
                tracker=tracker,
                normalizer=normalizer,
                ensembl_mapper=ensembl_mapper,
                gencode_clone_index=gencode_clone_index,
            ).from_dataframe(combined, label=f"concat({len(frames)} sheets)")
            post_pipe = post_concat(post_pipe)
            if not any(isinstance(step, WriteCsv) for step in post_pipe.steps):
                post_pipe = post_pipe.write_csv(out_path, sep=sep)
            result = post_pipe.run()
            tracker.write_sidecar(
                out_path,
                table_key=out_path.name,
                inputs=inputs,
                sub_table_prefix=sub_prefix,
            )
            return result

        mkdir_group_writable(out_path.parent)
        combined.to_csv(out_path, sep=sep, index=False)
        chmod_if_owned(out_path, 0o664)
        tracker.write_concat(
            out_path,
            inputs=inputs,
            sub_table_prefix=sub_prefix,
            sheets=sheet_keys,
            rows=len(combined),
        )
        return combined


def copy_file(src: str | Path, dst: str | Path, *, tracker: Tracker) -> None:
    """Pass-through copy of a companion file, recorded in the tracker.

    Used for files that need to ship to load-db unchanged (e.g. a patient
    list that's referenced from another table). The `dst` filename is the
    table key in the provenance YAML, and a sidecar
    `<dst>.preprocessing.yaml` is written next to it.
    """
    src = Path(src)
    dst = Path(dst)
    mkdir_group_writable(dst.parent)
    shutil.copyfile(src, dst)
    chmod_if_owned(dst, 0o664)
    tracker.note_input(src.name)
    tracker.record("copy_file", table=dst.name, source=src.name)
    tracker.write_sidecar(dst, inputs=[src.name])
