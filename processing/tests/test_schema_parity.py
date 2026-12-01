"""Parity tests for the cross-language shared_schema.json single source of truth."""

from __future__ import annotations

import importlib.resources
import json
from pathlib import Path

from processing import dataset_tags, instances
from processing.types.table_to_process_config import _OVERVIEW_MATRIX_METRICS

REPO_ROOT = Path(__file__).resolve().parents[2]
PY_SCHEMA_PATH = REPO_ROOT / "processing" / "src" / "processing" / "shared_schema.json"
TS_SCHEMA_PATH = REPO_ROOT / "web" / "lib" / "shared-schema.json"


def test_shared_schema_files_are_identical() -> None:
    assert PY_SCHEMA_PATH.is_file(), f"Missing {PY_SCHEMA_PATH}"
    assert TS_SCHEMA_PATH.is_file(), f"Missing {TS_SCHEMA_PATH}"

    py_text = PY_SCHEMA_PATH.read_text(encoding="utf-8")
    ts_text = TS_SCHEMA_PATH.read_text(encoding="utf-8")
    assert py_text == ts_text

    py_data = json.loads(py_text)
    ts_data = json.loads(ts_text)
    assert py_data == ts_data


def test_shared_schema_packaged_as_package_data() -> None:
    resource = importlib.resources.files("processing").joinpath("shared_schema.json")
    assert resource.is_file()
    assert json.loads(resource.read_text(encoding="utf-8")) == json.loads(
        PY_SCHEMA_PATH.read_text(encoding="utf-8")
    )


def test_dataset_tags_match_shared_schema() -> None:
    schema = json.loads(PY_SCHEMA_PATH.read_text(encoding="utf-8"))

    assert dataset_tags.MODEL_SYSTEMS == tuple(schema["model_systems"])
    assert dataset_tags.STAGES == tuple(schema["stages"])
    assert dataset_tags.EXPERIMENT_TYPES == tuple(schema["experiment_types"])
    assert dataset_tags.STUDY_KINDS == tuple(schema["study_kinds"])
    assert dataset_tags.STUDY_KINDS == (
        "perturbation",
        "case_control",
        "cell_type_reference",
        "age_association",
        "observational",
        "other",
    )
    assert dataset_tags.ANATOMY_OPTIONAL_MODEL_SYSTEMS == frozenset(
        schema["anatomy_optional_model_systems"]
    )
    assert dataset_tags.ANATOMY_LABEL_OVERRIDES == schema["anatomy_label_overrides"]
    assert dataset_tags.COARSE_REGION_KEYS == tuple(schema["coarse_region_keys"])
    assert (
        tuple(key for key, _ in dataset_tags.COARSE_REGIONS) + ("whole_organism",)
        == dataset_tags.COARSE_REGION_KEYS
    )


def test_instances_match_shared_schema() -> None:
    schema = json.loads(PY_SCHEMA_PATH.read_text(encoding="utf-8"))
    destinations = schema["destinations"]

    assert instances.INSTANCE_ORDER == tuple(destinations["order"])
    assert instances.REQUIRED_DESTINATION == destinations["required"]
    assert instances.REQUIRED_DESTINATION in instances.INSTANCE_ORDER


def test_overview_matrix_metrics_match_shared_schema() -> None:
    schema = json.loads(PY_SCHEMA_PATH.read_text(encoding="utf-8"))
    metrics = schema["overview_matrix_metrics"]

    assert _OVERVIEW_MATRIX_METRICS == frozenset(metrics.keys())
    assert metrics["neglog_p"] == {"default_domain": [1, 20]}
    assert metrics["neglog_q"] == {"default_domain": [1, 2]}
    assert metrics["signed_neglog_p"] == {"default_domain": [-5, 5], "mid": 0}
    assert metrics["activity_ratio"] == {"default_domain": [0, 2], "mid": 1}
