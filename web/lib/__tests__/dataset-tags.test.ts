import { describe, expect, it } from "vitest";
import {
  datasetOrganisms,
  sortSpecies,
  matchesRegion,
  matchesRegionFilter,
  REGION_GROUPS,
  regionFilterValue,
  parseTags,
  stageLabel,
  tagSelectSql,
} from "@/lib/dataset-tags";

describe("dataset tags", () => {
  it("parses the stored columns", () => {
    const tags = parseTags({
      model_system: "postmortem",
      anatomy: JSON.stringify([{ id: "UBERON:0001950", label: "neocortex" }]),
      anatomy_closure: JSON.stringify(["UBERON:0001950", "UBERON:0000955"]),
      anatomy_column: null,
      stage: "adult",
      stage_detail: null,
    });
    expect(tags.anatomy).toEqual([{ id: "UBERON:0001950", label: "neocortex" }]);
    expect(matchesRegion(tags.anatomy_closure, "UBERON:0000955")).toBe(true);
    expect(matchesRegion(tags.anatomy_closure, "UBERON:0002113")).toBe(false);
  });

  it("labels the brain term as whole brain, even from an older DB", () => {
    const tags = parseTags({
      model_system: "in_vivo",
      anatomy: JSON.stringify([{ id: "UBERON:0000955", label: "brain" }]),
      anatomy_closure: null,
      stage: null,
      stage_detail: null,
    });
    expect(tags.anatomy).toEqual([{ id: "UBERON:0000955", label: "Whole brain" }]);
  });

  it("treats malformed / missing JSON as untagged", () => {
    const tags = parseTags({
      model_system: null,
      anatomy: "not json",
      anatomy_closure: null,
      stage: null,
      stage_detail: null,
    });
    expect(tags.anatomy).toEqual([]);
    expect(tags.anatomy_closure).toEqual([]);
    expect(tags.anatomy_column).toBeNull();
  });

  it("formats the stage chip", () => {
    expect(stageLabel({ stage: "in_vitro", stage_detail: "NGN2 day 28" })).toBe(
      "In vitro · NGN2 day 28",
    );
    expect(stageLabel({ stage: null, stage_detail: null })).toBeNull();
  });

  it("NULL-aliases columns the DB predates", () => {
    const sql = tagSelectSql((c) => c === "model_system");
    expect(sql).toContain("model_system,");
    expect(sql).toContain("NULL AS anatomy_closure");
    expect(sql).toContain("NULL AS anatomy_map");
    expect(sql).toContain("NULL AS anatomy_map_closure");
  });

  it("parses anatomy_map and anatomy_map_closure JSON", () => {
    const tags = parseTags({
      model_system: "in_vivo",
      anatomy: JSON.stringify([{ id: "UBERON:0000955", label: "brain" }]),
      anatomy_closure: JSON.stringify(["UBERON:0000955"]),
      anatomy_column: "cell_type",
      anatomy_map: JSON.stringify({ Thalamus: ["UBERON:0001897"] }),
      anatomy_map_closure: JSON.stringify({ Thalamus: ["UBERON:0001897", "UBERON:0000955"] }),
      stage: null,
      stage_detail: null,
    });
    expect(tags.anatomy_map).toEqual({ Thalamus: ["UBERON:0001897"] });
    expect(tags.anatomy_map_closure).toEqual({ Thalamus: ["UBERON:0001897", "UBERON:0000955"] });
  });
});

describe("matchesRegionFilter", () => {
  const brodmann9 = {
    anatomy: [{ id: "UBERON:0013540", label: "Brodmann (1909) area 9" }],
    anatomy_closure: ["UBERON:0013540", "UBERON:0000451", "UBERON:0001870", "UBERON:0000956", "UBERON:0000955", "UBERON:0000468"],
  };
  const larva = {
    anatomy: [{ id: "UBERON:0000468", label: "multicellular organism" }],
    anatomy_closure: ["UBERON:0000468"],
  };

  it("matches a grouping term through subregions", () => {
    expect(matchesRegionFilter(brodmann9, "UBERON:0001870")).toBe(true);
    expect(matchesRegionFilter(brodmann9, "UBERON:0016538")).toBe(false);
  });

  it("matches an exact entry only when tagged with that term itself", () => {
    expect(matchesRegionFilter(larva, regionFilterValue({ id: "UBERON:0000468", exact: true }))).toBe(true);
    expect(matchesRegionFilter(brodmann9, regionFilterValue({ id: "UBERON:0000468", exact: true }))).toBe(false);
  });

  it("only lists regions in the vendored hierarchy order", () => {
    expect(REGION_GROUPS[0].label).toBe("Any brain region");
    expect(REGION_GROUPS.some((g) => g.id === "UBERON:0002113")).toBe(false);
  });

  it("takes species from organism_key, falling back to gene_species", () => {
    expect(datasetOrganisms({ organism_key: ["zebrafish"], gene_species: "human" })).toEqual(["zebrafish"]);
    expect(datasetOrganisms({ organism_key: [], gene_species: "human" })).toEqual(["human"]);
    expect(datasetOrganisms({ organism_key: null, gene_species: "mouse" })).toEqual(["mouse"]);
    expect(sortSpecies(["zebrafish", "rat", "human", "zebrafish"])).toEqual(["human", "zebrafish", "rat"]);
  });
});
