import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import type { RegionDrawing } from "@/lib/region-drawings";
import { IN_VITRO_STROKE } from "@/lib/brain-regions";
import { ERROR_TEXT, IN_VITRO, SIGNIFICANT_ROW } from "@/lib/palette";

export type RegionPaint = {
  fill: string;
  ink: string;
  /** Text appended to the region's label, e.g. "3" or "3 + 2 in vitro". Empty string omits parens. */
  countText: string;
  /** Accessible description, e.g. "Frontal lobe: 3 tissue datasets". */
  ariaLabel: string;
};

/** Detailed hover target including sub-structure attributes from atlas SVGs. */
export type BrainHoverInfo = {
  regionKey: string;
  dkt?: string;
  allenAcronym?: string;
  allenName?: string;
  allenId?: string;
};

/**
 * Rings drawn over regions:
 *   selected    — the region whose panel is open (solid, rose);
 *   cover       — spanned by the hovered / selected coarse bucket or multi-region class (long dashes, amber);
 *   invitro     — has in-vitro datasets (short dashes, violet), so organoids and
 *                 iPSC models never read as tissue;
 *   significant — FDR < 0.05 in quantitative signal mode (solid green with white halo);
 *   hover       — pointer / tree hover highlight (crisp dark outline).
 */
export type RingStyle = "selected" | "cover" | "invitro" | "significant" | "hover";
export type Ring = { key: string; style: RingStyle };
export type ParcelRing = { dkt: string; style: RingStyle };

const RING_CSS: Record<
  RingStyle,
  {
    /** Optional crisp outer stroke used ONLY for parcel/in-vitro/merged surface outlines (never per-sub-nucleus). */
    stroke: string;
    width: string;
    dash: string | null;
    halo?: string;
    /** When true, highlights via spotlight (dims unselected regions) with zero color wash or sub-nucleus lines. */
    spotlightOnly?: boolean;
  }
> = {
  // Pure spotlight for selected regions & broader-region buckets: dims unselected
  // regions instead of tinting fills (which muddies blue+amber into grey) or
  // stroking dozens of tiny Allen sub-nuclei.
  selected: { stroke: "#111827", width: "1.6", dash: null, spotlightOnly: true },
  cover: { stroke: "#111827", width: "1.5", dash: "5 3", spotlightOnly: true },
  invitro: { stroke: IN_VITRO_STROKE, width: "1.8", dash: IN_VITRO.dash, halo: "3" },
  significant: { stroke: SIGNIFICANT_ROW.accent, width: "1.5", dash: null, halo: "2.4" },
  hover: { stroke: "#111827", width: "1.4", dash: null },
};

// Drawings are static assets; fetch each once per page load.
const svgCache = new Map<string, Promise<string>>();
function loadSvg(src: string): Promise<string> {
  let p = svgCache.get(src);
  if (!p) {
    p = fetch(src).then((r) => {
      if (!r.ok) throw new Error(`${src}: ${r.status}`);
      return r.text();
    });
    p.catch(() => svgCache.delete(src));
    svgCache.set(src, p);
  }
  return p;
}

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

const OVERLAY = "data-region-overlay";
const EMPTY_PARCEL_RINGS: readonly ParcelRing[] = [];

/**
 * One drawing with clickable regions. The geometry is a vendored SVG whose
 * clickable elements carry data-region="<key>" (contract in
 * web/public/regions/README.txt); this component only finds those elements,
 * paints them, and reports hover / click by key. It knows nothing about the
 * shapes, so any SVG following the contract drops in.
 */
export default function BrainDrawing({
  drawing,
  paint,
  paintParcel,
  rings,
  parcelRings = EMPTY_PARCEL_RINGS,
  selectedKey,
  showLabels = true,
  fitBox = false,
  onHover,
  onHoverSub,
  onSelect,
  onSelectSub,
}: {
  drawing: RegionDrawing;
  paint: (key: string) => RegionPaint;
  /** Optional per-parcel paint override for DKT SVGs (elements with data-dkt). */
  paintParcel?: (dkt: string, regionKey: string) => RegionPaint | null;
  rings: readonly Ring[];
  /** Optional rings drawn on individual data-dkt parcels. */
  parcelRings?: readonly ParcelRing[];
  selectedKey: string | null;
  /** Whether to show <text data-label-for> overlays (default true). */
  showLabels?: boolean;
  /** When true, fill the parent box proportionally (used for uniform coronal grid cards). */
  fitBox?: boolean;
  onHover?: (key: string | null, pos?: { clientX: number; clientY: number }) => void;
  /** Detailed hover callback including sub-structure attributes (data-dkt / data-allen-acronym). */
  onHoverSub?: (info: BrainHoverInfo | null) => void;
  onSelect: (key: string) => void;
  /** Optional detailed selection callback including sub-structure attributes. */
  onSelectSub?: (info: BrainHoverInfo) => void;
}) {
  const [prevSrc, setPrevSrc] = useState(drawing.src);
  const [svg, setSvg] = useState<{ src: string; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  if (prevSrc !== drawing.src) {
    setPrevSrc(drawing.src);
    setError(null);
  }

  useEffect(() => {
    let cancelled = false;
    loadSvg(drawing.src)
      .then((text) => {
        if (cancelled) return;
        setError(null);
        setSvg({ src: drawing.src, text });
      })
      .catch((e) => {
        if (cancelled) return;
        setError(String(e?.message ?? e));
      });
    return () => {
      cancelled = true;
    };
  }, [drawing.src]);

  const ready = svg?.src === drawing.src;
  const svgText = ready ? svg.text : null;

  // Inline the SVG imperatively, once per file: React leaves a childless
  // div's content alone, so hover re-renders never replace the elements
  // (dangerouslySetInnerHTML re-set it, which swallowed clicks mid-gesture).
  // Vendored, same-origin static SVG (web/public/regions); no user input.
  useIsomorphicLayoutEffect(() => {
    if (box.current) box.current.innerHTML = svgText ?? "";
  }, [svgText]);

  // Paint after every render that changes colours, selection or rings.
  useEffect(() => {
    const root = box.current?.querySelector("svg");
    if (!ready || !root) return;
    root.setAttribute("role", "group");
    root.setAttribute("aria-label", `${drawing.title} (schematic)`);
    root.style.width = "100%";
    root.style.height = fitBox ? "100%" : "auto";
    root.style.display = "block";

    const regions = Array.from(root.querySelectorAll<SVGGraphicsElement>("[data-region]"));
    const strokeFill = root.getAttribute("data-region-stroke") === "fill";
    // Spotlight: when a drawn region or broader bucket is active, dim unselected
    // regions softly so the active region(s) stand out with their true data color
    // and zero muddy tint washes or per-sub-nucleus outline clutter.
    const focusKeys = new Set<string>();
    const hoverKeys = new Set<string>();
    for (const r of rings) {
      if (r.style === "selected" || r.style === "cover") focusKeys.add(r.key);
      if (r.style === "hover") hoverKeys.add(r.key);
    }
    const hasFocus = focusKeys.size > 0;

    for (const el of regions) {
      const key = el.getAttribute("data-region")!;
      const dkt = el.getAttribute("data-dkt");
      const parcelPaint = dkt && paintParcel ? paintParcel(dkt, key) : null;
      const p = parcelPaint ?? paint(key);
      el.style.fill = p.fill;
      const isFocused = !hasFocus || focusKeys.has(key);
      const isHovered = hoverKeys.has(key);
      el.style.opacity = isFocused ? "1" : isHovered ? "0.65" : "0.22";
      el.style.filter = isHovered && isFocused ? "brightness(0.92)" : "";
      el.style.transition = "fill 260ms ease, opacity 200ms ease";
      // data-region-stroke="fill": the file draws a region as many pieces and
      // ships its own merged outlines, so hide the internal piece boundaries.
      el.style.stroke = strokeFill ? p.fill : parcelPaint ? "#9ca3af" : "#ffffff";
      el.style.strokeWidth = strokeFill ? "0.6" : parcelPaint ? "1" : "1.5";
      el.style.strokeLinejoin = "round";
      // Stroke widths in screen pixels, whatever scale the file's geometry has.
      el.style.setProperty("vector-effect", "non-scaling-stroke");
      el.style.cursor = "pointer";
      el.setAttribute("tabindex", "0");
      el.setAttribute("role", "button");
      el.setAttribute("aria-label", p.ariaLabel);
      el.setAttribute("aria-pressed", String(selectedKey === key));
    }

    // Overlays: crisp strokes ONLY for explicit merged surface outlines (`data-outline`),
    // parcel rings, or in-vitro rings — never stroking dozens of individual sub-nuclei.
    root.querySelectorAll(`[${OVERLAY}]`).forEach((n) => n.remove());
    const overlay = document.createElementNS("http://www.w3.org/2000/svg", "g");
    overlay.setAttribute(OVERLAY, "");
    overlay.setAttribute("pointer-events", "none");
    const firstLabel = root.querySelector("text[data-label-for]");
    root.insertBefore(overlay, firstLabel?.parentNode === root ? firstLabel : null);
    const overlayCtm = (overlay as unknown as SVGGraphicsElement).getCTM?.() ?? null;
    const order: RingStyle[] = ["invitro", "significant", "cover", "hover", "selected"];

    const appendStrokeForEl = (el: SVGGraphicsElement, style: RingStyle) => {
      const css = RING_CSS[style];
      const clone = el.cloneNode(false) as SVGGraphicsElement;
      clone.removeAttribute("data-outline");
      clone.removeAttribute("data-region");
      clone.removeAttribute("data-dkt");
      clone.removeAttribute("tabindex");
      clone.removeAttribute("role");
      clone.removeAttribute("aria-label");
      clone.removeAttribute("aria-pressed");
      clone.setAttribute("data-ring", style);
      clone.style.cssText = "";
      clone.style.fill = "none";
      clone.style.stroke = css.stroke;
      clone.style.strokeWidth = css.width;
      if (css.dash) clone.style.strokeDasharray = css.dash;
      clone.style.setProperty("vector-effect", "non-scaling-stroke");

      let halo: SVGGraphicsElement | null = null;
      if (css.halo) {
        halo = clone.cloneNode(false) as SVGGraphicsElement;
        halo.setAttribute("data-ring", `${style}-halo`);
        halo.style.stroke = IN_VITRO.halo;
        halo.style.strokeWidth = css.halo;
        halo.style.strokeLinejoin = "round";
      }

      const ctm = el.getCTM?.();
      if (ctm && overlayCtm) {
        const m = overlayCtm.inverse().multiply(ctm);
        clone.setAttribute("transform", `matrix(${m.a} ${m.b} ${m.c} ${m.d} ${m.e} ${m.f})`);
      }
      const clip = el.closest("[clip-path]")?.getAttribute("clip-path");
      if (clip && !clone.getAttribute("clip-path")) clone.setAttribute("clip-path", clip);
      if (halo) {
        if (clone.getAttribute("transform")) halo.setAttribute("transform", clone.getAttribute("transform")!);
        if (clone.getAttribute("clip-path")) halo.setAttribute("clip-path", clone.getAttribute("clip-path")!);
        overlay.appendChild(halo);
      }
      overlay.appendChild(clone);
    };

    type UnifiedRing =
      | { kind: "region"; key: string; style: RingStyle }
      | { kind: "parcel"; dkt: string; style: RingStyle };
    const unified: UnifiedRing[] = [
      ...rings.map((r) => ({ kind: "region" as const, key: r.key, style: r.style })),
      ...parcelRings.map((r) => ({ kind: "parcel" as const, dkt: r.dkt, style: r.style })),
    ].sort((a, b) => order.indexOf(a.style) - order.indexOf(b.style));

    for (const item of unified) {
      const css = RING_CSS[item.style];
      if (item.kind === "parcel") {
        const els = Array.from(
          root.querySelectorAll<SVGGraphicsElement>(`[data-dkt="${CSS.escape(item.dkt)}"]`),
        );
        for (const el of els) appendStrokeForEl(el, item.style);
      } else {
        const outline = root.querySelector<SVGGraphicsElement>(
          `[data-outline="${CSS.escape(item.key)}"]`,
        );
        if (css.spotlightOnly || item.style === "hover") {
          // On surface drawings with a single clean merged lobe outline, add a subtle outer edge;
          // on multi-piece coronal slices, spotlight dimming alone keeps anatomy crystal-clear.
          if (outline && item.style === "selected") appendStrokeForEl(outline, item.style);
        } else {
          const sources = outline
            ? [outline]
            : regions.filter((r) => r.getAttribute("data-region") === item.key);
          for (const el of sources) appendStrokeForEl(el, item.style);
        }
      }
    }

    for (const t of Array.from(root.querySelectorAll<SVGTextElement>("text[data-label-for]"))) {
      if (!showLabels) {
        t.style.display = "none";
        continue;
      }
      t.style.display = "";
      const key = t.getAttribute("data-label-for")!;
      const p = paint(key);
      if (!t.hasAttribute("data-name")) t.setAttribute("data-name", t.textContent ?? "");
      const name = t.getAttribute("data-name") ?? "";
      t.textContent = p.countText ? `${name} (${p.countText})` : name;
      if (!t.hasAttribute("text-anchor")) t.setAttribute("text-anchor", "middle");
      if (!t.hasAttribute("font-size")) t.style.fontSize = "13px";
      t.style.fontWeight = "600";
      const ink = t.getAttribute("data-ink") === "auto" ? p.ink : "#374151";
      t.style.fill = ink;
      // A halo in the opposite tone keeps labels readable across region
      // boundaries.
      t.style.stroke = ink === "#ffffff" ? "rgba(17,24,39,0.45)" : "rgba(255,255,255,0.85)";
      t.style.strokeWidth = "3px";
      t.style.strokeLinejoin = "round";
      t.style.setProperty("paint-order", "stroke");
      t.style.pointerEvents = "none";
      t.style.userSelect = "none";
    }
  }, [ready, svgText, drawing.title, drawing.group, fitBox, paint, paintParcel, rings, parcelRings, selectedKey, showLabels]);

  const infoAt = (target: EventTarget | null): BrainHoverInfo | null => {
    const el = (target as Element | null)?.closest?.("[data-region]");
    if (!el) return null;
    const regionKey = el.getAttribute("data-region");
    if (!regionKey) return null;
    const dkt = el.getAttribute("data-dkt") ?? undefined;
    const allenAcronym = el.getAttribute("data-allen-acronym") ?? undefined;
    const allenName = el.getAttribute("data-allen-name") ?? undefined;
    const allenId = el.getAttribute("data-allen-id") ?? undefined;
    return { regionKey, dkt, allenAcronym, allenName, allenId };
  };

  const onMove = (e: MouseEvent<HTMLDivElement>) => {
    const info = infoAt(e.target);
    const key = info?.regionKey ?? null;
    onHover?.(key, key ? { clientX: e.clientX, clientY: e.clientY } : undefined);
    onHoverSub?.(info);
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const info = infoAt(e.target);
    if (info && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      onSelect(info.regionKey);
      onSelectSub?.(info);
    }
  };

  if (error) {
    return <p style={{ color: ERROR_TEXT, fontSize: 13 }}>Could not load the drawing ({error}).</p>;
  }
  return (
    <div
      ref={box}
      onMouseMove={onMove}
      onMouseLeave={() => {
        onHover?.(null);
        onHoverSub?.(null);
      }}
      onClick={(e) => {
        const info = infoAt(e.target);
        if (info) {
          onSelect(info.regionKey);
          onSelectSub?.(info);
        }
      }}
      onKeyDown={onKey}
      onFocus={(e) => {
        // Keyboard focus only: a mouse click also focuses the region, and
        // the card must not pop up away from the pointer then. Place it at
        // the focused region.
        const el = e.target as Element;
        const info = infoAt(el);
        if (!info || !el.matches?.(":focus-visible")) return;
        const r = el.getBoundingClientRect();
        onHover?.(info.regionKey, { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 });
        onHoverSub?.(info);
      }}
      onBlur={() => {
        onHover?.(null);
        onHoverSub?.(null);
      }}
      // Reserve the drawing's space while the file loads (no layout shift).
      style={
        fitBox
          ? { width: "100%", height: "100%" }
          : { aspectRatio: `${drawing.viewBox[0]} / ${drawing.viewBox[1]}`, width: "100%" }
      }
    />
  );
}
