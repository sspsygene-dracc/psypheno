import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { REGIONS } from "@/lib/brain-regions";
import allenHumanMap from "@/lib/regions/allen-human-regions.json";
import dktLobes from "@/lib/regions/dkt-lobes.json";
import {
  BRAIN_HIERARCHY,
  DKT_PARCEL_LABELS,
  DKT_TO_GANDAL_AREA,
  GANDAL_AREAS,
  SHI_CELL_CLASSES,
  SHI_CLASS_MAP,
  SIGNAL_EXAMPLE_QUERIES,
  UNASSAYED_FILL,
  ZERO_SIGNAL_FILL,
  degCountPaint,
  directionAgreementPaint,
  divergingLogFcPaint,
  fracSigPaint,
  type StructureNode,
} from "@/lib/regions/signal-defs";

function readSvg(name: string): string {
  return fs.readFileSync(
    path.resolve(__dirname, "../../public/regions", name),
    "utf8",
  );
}

function collectNodes(nodes: readonly StructureNode[]): StructureNode[] {
  const out: StructureNode[] = [];
  for (const n of nodes) {
    out.push(n);
    if (n.children) out.push(...collectNodes(n.children));
  }
  return out;
}

describe("Gandal 2022 Brodmann -> DKT mapping", () => {
  const lateral = readSvg("human-lateral.svg");
  const medial = readSvg("human-medial.svg");
  const svgParcels = new Set(
    Array.from(
      `${lateral}\n${medial}`.matchAll(/data-region="[^"]+" data-dkt="([^"]+)"/g),
      (m) => m[1],
    ),
  );
  const parcelToLobe = new Map<string, string>();
  for (const [lobe, parcels] of Object.entries(dktLobes.lobes)) {
    for (const p of parcels) parcelToLobe.set(p, lobe);
  }

  it("maps each DKT parcel to at most one Brodmann area (strictly disjoint)", () => {
    const seen = new Set<string>();
    for (const area of GANDAL_AREAS) {
      for (const p of area.dktParcels) {
        expect(seen.has(p), `DKT parcel "${p}" assigned twice`).toBe(false);
        seen.add(p);
      }
    }
    expect(DKT_TO_GANDAL_AREA.size).toBe(seen.size);
  });

  it("only references DKT parcels present in the vendored SVGs and inside the matching lobe", () => {
    for (const area of GANDAL_AREAS) {
      for (const p of area.dktParcels) {
        expect(svgParcels.has(p), `Parcel "${p}" missing from human SVGs`).toBe(true);
        expect(
          parcelToLobe.get(p),
          `Parcel "${p}" lobe mismatch for ${area.key}`,
        ).toBe(area.lobeKey);
      }
    }
  });

  it("provides human-readable labels for every drawn DKT parcel", () => {
    for (const p of svgParcels) {
      expect(DKT_PARCEL_LABELS[p], `Missing label for DKT parcel "${p}"`).toBeTruthy();
    }
  });

  it("leaves BA38 (temporal pole) unmapped on DKT because ggsegDKT has no temporalpole parcel", () => {
    const ba38 = GANDAL_AREAS.find((a) => a.key === "ba38");
    expect(ba38?.dktParcels).toEqual([]);
    expect(svgParcels.has("temporalpole")).toBe(false);
  });
});

describe("Shi 2026 mouse cell-class classification", () => {
  const drawnMouseKeys = new Set(
    REGIONS.mouse.filter((r) => r.kind === "drawn").map((r) => r.key),
  );

  it("covers all 22 unique neuronal classes without duplicates", () => {
    expect(SHI_CELL_CLASSES.length).toBe(22);
    expect(SHI_CLASS_MAP.size).toBe(22);
  });

  it("only references valid drawn mouse regions for single-region and multi-region spans", () => {
    for (const c of SHI_CELL_CLASSES) {
      if (c.placement === "region") {
        expect(drawnMouseKeys.has(c.regionKey), `Invalid regionKey ${c.regionKey}`).toBe(true);
      } else {
        for (const s of c.spans) {
          expect(drawnMouseKeys.has(s), `Invalid span region ${s}`).toBe(true);
        }
      }
    }
  });
});

describe("BRAIN_HIERARCHY structure trees", () => {
  const areaKeys = new Set(GANDAL_AREAS.map((a) => a.key));

  it("references only valid human region and Brodmann area keys", () => {
    const humanKeys = new Set(REGIONS.human.map((r) => r.key));
    for (const node of collectNodes(BRAIN_HIERARCHY.human)) {
      if (node.regionKey) {
        expect(humanKeys.has(node.regionKey), `Unknown human region ${node.regionKey}`).toBe(true);
      }
      if (node.areaKey) {
        expect(areaKeys.has(node.areaKey), `Unknown areaKey ${node.areaKey}`).toBe(true);
      }
    }
  });

  it("references only valid mouse region keys and includes every drawn mouse region", () => {
    const mouseKeys = new Set(REGIONS.mouse.map((r) => r.key));
    const treeRegions = new Set<string>();
    for (const node of collectNodes(BRAIN_HIERARCHY.mouse)) {
      if (node.regionKey) {
        expect(mouseKeys.has(node.regionKey), `Unknown mouse region ${node.regionKey}`).toBe(true);
        treeRegions.add(node.regionKey);
      }
    }
    for (const r of REGIONS.mouse) {
      if (r.kind === "drawn") {
        expect(treeRegions.has(r.key), `Drawn mouse region ${r.key} missing from tree`).toBe(true);
      }
    }
  });
});

describe("Signal colour helpers", () => {
  it("paints null log2FC as unassayed, negative as blue-dominant, positive as red-dominant", () => {
    expect(divergingLogFcPaint(null).fill).toBe(UNASSAYED_FILL);
    const down = divergingLogFcPaint(-0.6).fill.match(/\d+/g)!.map(Number);
    const up = divergingLogFcPaint(0.6).fill.match(/\d+/g)!.map(Number);
    expect(down[2]).toBeGreaterThan(down[0]); // blue > red
    expect(up[0]).toBeGreaterThan(up[2]); // red > blue
  });

  it("paints 0 DEGs as neutral grey and darkens with more DEGs", () => {
    expect(degCountPaint(0).fill).toBe(ZERO_SIGNAL_FILL);
    const low = degCountPaint(1).fill.match(/\d+/g)!.map(Number);
    const high = degCountPaint(200).fill.match(/\d+/g)!.map(Number);
    expect(low[0] + low[1] + low[2]).toBeGreaterThan(high[0] + high[1] + high[2]);
  });

  it("paints k/n significance share and direction agreement consistently", () => {
    expect(fracSigPaint(0, 0).fill).toBe(UNASSAYED_FILL);
    expect(fracSigPaint(0, 3).fill).toBe(ZERO_SIGNAL_FILL);
    const lowFrac = fracSigPaint(1, 4).fill.match(/\d+/g)!.map(Number);
    const fullFrac = fracSigPaint(4, 4).fill.match(/\d+/g)!.map(Number);
    expect(lowFrac[0] + lowFrac[1] + lowFrac[2]).toBeGreaterThan(
      fullFrac[0] + fullFrac[1] + fullFrac[2],
    );

    expect(directionAgreementPaint(null).fill).toBe(UNASSAYED_FILL);
    const allDown = directionAgreementPaint(-1).fill.match(/\d+/g)!.map(Number);
    const allUp = directionAgreementPaint(1).fill.match(/\d+/g)!.map(Number);
    expect(allDown[2]).toBeGreaterThan(allDown[0]);
    expect(allUp[0]).toBeGreaterThan(allUp[2]);
  });

  it("formats Try example queries as explicit perturbed -> target pairs", () => {
    expect(SIGNAL_EXAMPLE_QUERIES.length).toBeGreaterThanOrEqual(4);
    for (const ex of SIGNAL_EXAMPLE_QUERIES) {
      expect(ex.label).toContain("→");
      expect(ex.perturbed).toBeTruthy();
      expect(ex.target).toBeTruthy();
    }
  });
});

describe("Allen Human Reference Atlas coronal sections", () => {
  it("maps Allen human structure rules to drawn human regions with matching UBERON ids", () => {
    for (const rule of allenHumanMap.rules) {
      const r = REGIONS.human.find((x) => x.key === rule.region);
      expect(r, rule.region).toBeDefined();
      expect(r!.kind).toBe("drawn");
      expect(rule.uberon).toBe(r!.uberon);
    }
    const ruled = new Set(allenHumanMap.rules.map((r) => r.region));
    for (const r of REGIONS.human) {
      if (r.kind === "drawn") expect(ruled.has(r.key), r.key).toBe(true);
    }
  });

  it("covers all 13 drawn human brain regions across the 5 vendored Allen coronal SVGs", () => {
    const drawnAcrossCoronal = new Set<string>();
    for (let i = 1; i <= 5; i++) {
      const svg = readSvg(`human-coronal-${i}.svg`);
      for (const m of svg.matchAll(/data-region="([^"]+)"/g)) {
        drawnAcrossCoronal.add(m[1]);
      }
    }
    for (const r of REGIONS.human) {
      if (r.kind === "drawn") {
        expect(drawnAcrossCoronal.has(r.key), `Coronal SVGs missing ${r.key}`).toBe(true);
      }
    }
  });
});
