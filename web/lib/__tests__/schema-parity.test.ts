import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  STUDY_KIND_DESCRIPTIONS,
  STUDY_KIND_LABELS,
} from "@/lib/brain-regions";
import {
  ANATOMY_LABEL_OVERRIDES,
  ANATOMY_OPTIONAL_MODEL_SYSTEMS,
  ANATOMY_REGION_DESCRIPTIONS,
  ANATOMY_REGION_LABELS,
  COARSE_REGION_KEYS,
  EXPERIMENT_TYPES,
  EXPERIMENT_TYPE_DESCRIPTIONS,
  EXPERIMENT_TYPE_LABELS,
  MODEL_SYSTEMS,
  MODEL_SYSTEM_DESCRIPTIONS,
  MODEL_SYSTEM_LABELS,
  STAGES,
  STAGE_LABELS,
  STUDY_KINDS,
} from "@/lib/dataset-tags";
import {
  DESTINATION_ORDER,
  REQUIRED_DESTINATION,
} from "@/lib/destination-labels";
import { COLOR_SCALES } from "@/lib/matrix-color-scales";
import webSchema from "@/lib/shared-schema.json";

const REPO_ROOT = path.resolve(__dirname, "../../..");
const TS_SCHEMA_PATH = path.join(REPO_ROOT, "web/lib/shared-schema.json");
const PY_SCHEMA_PATH = path.join(
  REPO_ROOT,
  "processing/src/processing/shared_schema.json",
);

describe("shared_schema.json cross-language parity", () => {
  it("matches processing/src/processing/shared_schema.json exactly", () => {
    const tsRaw = fs.readFileSync(TS_SCHEMA_PATH, "utf8");
    const pyRaw = fs.readFileSync(PY_SCHEMA_PATH, "utf8");

    expect(tsRaw).toBe(pyRaw);
    expect(JSON.parse(tsRaw)).toEqual(JSON.parse(pyRaw));
    expect(webSchema).toEqual(JSON.parse(pyRaw));
  });

  it("matches dataset-tags keys and order", () => {
    expect(MODEL_SYSTEMS).toEqual(webSchema.model_systems);
    expect(Object.keys(MODEL_SYSTEM_LABELS)).toEqual(webSchema.model_systems);
    expect(Object.keys(MODEL_SYSTEM_DESCRIPTIONS)).toEqual(
      webSchema.model_systems,
    );

    expect(STAGES).toEqual(webSchema.stages);
    expect(Object.keys(STAGE_LABELS)).toEqual(webSchema.stages);

    expect(EXPERIMENT_TYPES).toEqual(webSchema.experiment_types);
    expect(Object.keys(EXPERIMENT_TYPE_LABELS)).toEqual(
      webSchema.experiment_types,
    );
    expect(Object.keys(EXPERIMENT_TYPE_DESCRIPTIONS)).toEqual(
      webSchema.experiment_types,
    );

    expect(ANATOMY_OPTIONAL_MODEL_SYSTEMS).toEqual(
      webSchema.anatomy_optional_model_systems,
    );
    expect(ANATOMY_LABEL_OVERRIDES).toEqual(webSchema.anatomy_label_overrides);

    expect(COARSE_REGION_KEYS).toEqual(webSchema.coarse_region_keys);
    expect(Object.keys(ANATOMY_REGION_LABELS)).toEqual(
      webSchema.coarse_region_keys,
    );
    expect(Object.keys(ANATOMY_REGION_DESCRIPTIONS)).toEqual(
      webSchema.coarse_region_keys,
    );
  });

  it("matches study_kinds keys and order", () => {
    expect(STUDY_KINDS).toEqual(webSchema.study_kinds);
    expect(webSchema.study_kinds).toEqual([
      "perturbation",
      "case_control",
      "cell_type_reference",
      "age_association",
      "observational",
      "other",
    ]);
    expect(Object.keys(STUDY_KIND_LABELS)).toEqual(webSchema.study_kinds);
    expect(Object.keys(STUDY_KIND_DESCRIPTIONS)).toEqual(webSchema.study_kinds);
  });

  it("matches destination order and required destination", () => {
    expect(DESTINATION_ORDER).toEqual(webSchema.destinations.order);
    expect(REQUIRED_DESTINATION).toBe(webSchema.destinations.required);
    expect(DESTINATION_ORDER).toContain(REQUIRED_DESTINATION);
  });

  it("has subset parity between overview_matrix_metrics and COLOR_SCALES", () => {
    type MetricSpec = { default_domain: number[]; mid?: number };
    const metrics = webSchema.overview_matrix_metrics as Record<
      string,
      MetricSpec
    >;

    for (const [key, spec] of Object.entries(metrics)) {
      expect(COLOR_SCALES).toHaveProperty(key);
      const scale = COLOR_SCALES[key];
      expect(scale.domain).toEqual(spec.default_domain);
      if (spec.mid !== undefined) {
        expect(scale.mid).toBe(spec.mid);
      } else {
        expect(scale.mid).toBeUndefined();
      }
    }

    expect(COLOR_SCALES.activity_ratio.domain).toEqual([0, 2]);
    expect(COLOR_SCALES.activity_ratio.mid).toBe(1);
    expect(COLOR_SCALES.signed_neglog_p.domain).toEqual([-5, 5]);
    expect(COLOR_SCALES.signed_neglog_p.mid).toBe(0);

    // UI / materializer-only scales remain in COLOR_SCALES.
    expect(COLOR_SCALES).toHaveProperty("sig_readouts");
    expect(COLOR_SCALES).toHaveProperty("frac_sig");
    expect(COLOR_SCALES).toHaveProperty("direction_agreement");
  });
});
