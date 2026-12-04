#!/usr/bin/env python3
"""Build web/public/regions/human-coronal-*.svg from Allen Human Reference Atlas SVGs.

Input: coronal section SVGs from Allen Human Reference Atlas (atlas 265297126,
"Human, 34 years, Cortex - Mod. Brodmann", graphic groups 265297119 + 266932194)
plus the human structure ontology (structure graph 10).

Keeps Allen's polygons intact (coordinates rounded, uniformly scaled to WIDTH
with clean padding). Tags clickable structures with:
  data-region         /regions human region key (web/lib/regions/allen-human-regions.json)
  data-allen-id       Allen human structure id
  data-allen-acronym  Allen acronym (e.g. MFG, CA1, Pu, TH)
  data-allen-name     Human-readable structure name
  data-allen-path     Allen structure_id_path (for tests)

White matter and ventricles render as crisp neutral anatomical context;
unmapped grey matter (e.g. amygdala, globus pallidus) renders neutral grey.

Usage:
  build_human_coronal_svg.py SECTION_FULL.svg structures_human.json allen-human-regions.json OUT.svg
"""

from __future__ import annotations

import json
import re
import sys
import xml.etree.ElementTree as ET

WIDTH = 380.0
PAD = 10.0
NUM = re.compile(r"-?\d+(?:\.\d+)?(?:e-?\d+)?")
WHITE_MATTER_ROOT = 9218
VENTRICLE_ROOT = 9352


def fmt(v: float) -> str:
    return f"{v:.1f}".rstrip("0").rstrip(".")


def round_path(d: str) -> str:
    d = re.sub(r"\s+", " ", d.strip())
    return NUM.sub(lambda m: fmt(float(m.group())), d)


def region_for(path_ids: list[int], rules: list[dict]) -> str | None:
    sid = path_ids[-1]
    for rule in rules:
        for a in rule["allen"]:
            if (sid == a["id"]) if a.get("exact") else (a["id"] in path_ids):
                return rule["region"]
    return None


def xml_esc(s: str) -> str:
    return (
        s.replace("&", "&amp;")
        .replace('"', "&quot;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
    )


def main(argv: list[str]) -> int:
    src, structures_json, rules_json, out = argv[1:5]
    structures = {s["id"]: s for s in json.load(open(structures_json))["msg"]}
    rules = json.load(open(rules_json))["rules"]

    tree = ET.parse(src)
    root = tree.getroot()
    raw_w = float(root.get("width"))
    raw_h = float(root.get("height"))

    # Allen human SVGs place paths inside <g transform="scale(7.0, 7.0)"> groups.
    # Detect group scale factor so we transform cleanly into [0..WIDTH] x [0..H].
    group_scale = 1.0
    for g in root.findall(".//{http://www.w3.org/2000/svg}g"):
        tf = g.get("transform") or ""
        m = re.search(r"scale\(\s*([\d.]+)", tf)
        if m and float(m.group(1)) > 1.0:
            group_scale = float(m.group(1))
            break

    eff_w = raw_w / group_scale
    eff_h = raw_h / group_scale
    k = (WIDTH - 2 * PAD) / eff_w
    height = eff_h * k + 2 * PAD

    wm_paths: list[dict] = []
    cortex_paths: list[dict] = []
    sub_unmapped: list[dict] = []
    sub_mapped: list[dict] = []
    vent_paths: list[dict] = []

    cortical_regions = {"frontal", "parietal", "temporal", "occipital", "cingulate", "insula"}

    for el in root.iter("{http://www.w3.org/2000/svg}path"):
        sid_raw = el.get("structure_id")
        d_raw = el.get("d")
        if not sid_raw or not d_raw:
            continue
        sid = int(sid_raw)
        s = structures.get(sid)
        path_ids = (
            [int(x) for x in s["structure_id_path"].strip("/").split("/")]
            if s
            else [sid]
        )
        reg = region_for(path_ids, rules)
        item = {
            "sid": sid,
            "acronym": s["acronym"] if s else "?",
            "name": (s["name"] if s else "?").replace(", left", "").replace(", right", ""),
            "path": s["structure_id_path"] if s else f"/{sid}/",
            "region": reg,
            "d": round_path(d_raw),
        }
        if WHITE_MATTER_ROOT in path_ids:
            wm_paths.append(item)
        elif VENTRICLE_ROOT in path_ids:
            vent_paths.append(item)
        elif reg in cortical_regions:
            cortex_paths.append(item)
        elif reg:
            sub_mapped.append(item)
        else:
            sub_unmapped.append(item)

    lines = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {fmt(WIDTH)} {fmt(height)}">',
        "  <!-- Allen Human Reference Atlas (34 years, atlas 265297126), coronal section",
        "       (left hemisphere; midline on right). Image credit: Allen Institute,",
        "       https://alleninstitute.org/citation-policy/ . Built by",
        "       data/regions/build_human_coronal_svg.py (see makeDoc.txt). -->",
        f'  <g transform="translate({fmt(PAD)},{fmt(PAD)}) scale({k:.6f})">',
    ]

    def emit_bg(p: dict, fill: str, stroke: str, sw: str) -> None:
        lines.append(
            f'    <path data-allen-id="{p["sid"]}" data-allen-acronym="{xml_esc(p["acronym"])}" '
            f'data-allen-name="{xml_esc(p["name"])}" data-allen-path="{p["path"]}" '
            f'fill="{fill}" stroke="{stroke}" stroke-width="{sw}" '
            f'vector-effect="non-scaling-stroke" pointer-events="none" d="{p["d"]}"/>'
        )

    def emit_region(p: dict) -> None:
        lines.append(
            f'    <path data-region="{p["region"]}" data-allen-id="{p["sid"]}" '
            f'data-allen-acronym="{xml_esc(p["acronym"])}" '
            f'data-allen-name="{xml_esc(p["name"])}" data-allen-path="{p["path"]}" '
            f'd="{p["d"]}"/>'
        )

    # Layer order: white matter -> cortical gyri -> unmapped subcortical -> mapped subcortical -> ventricles
    for p in wm_paths:
        emit_bg(p, "#f8fafc", "#cbd5e1", "0.7")
    for p in cortex_paths:
        emit_region(p)
    for p in sub_unmapped:
        emit_bg(p, "#e5e7eb", "#9ca3af", "0.7")
    for p in sub_mapped:
        emit_region(p)
    for p in vent_paths:
        emit_bg(p, "#ffffff", "#9ca3af", "0.8")

    lines.append("  </g>")
    lines.append("</svg>")

    with open(out, "w") as f:
        f.write("\n".join(lines) + "\n")
    regs = sorted({p["region"] for p in cortex_paths + sub_mapped if p["region"]})
    print(f"{out}: viewBox 0 0 {fmt(WIDTH)} {fmt(height)} | {len(cortex_paths)+len(sub_mapped)} clickable paths | regions={regs}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
