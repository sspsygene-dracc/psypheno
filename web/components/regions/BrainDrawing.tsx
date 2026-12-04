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
import { ERROR_TEXT, IN_VITRO, REGION_RING, SIGNIFICANT_ROW } from "@/lib/palette";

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
  { stroke: string; width: string; dash: string | null; halo?: string }
> = {
  // Bright, so it shows on the darkest and the palest fills alike.
  selected: { stroke: REGION_RING.selected, width: "4", dash: null },
  cover: { stroke: REGION_RING.cover, width: "3.5", dash: "9 5" },
  // White halo underneath, so dashes / significance green read on dark fills too.
  invitro: { stroke: IN_VITRO_STROKE, width: "3", dash: IN_VITRO.dash, halo: "5" },
  significant: { stroke: SIGNIFICANT_ROW.accent, width: "2.8", dash: null, halo: "4.8" },
  hover: { stroke: "#111827", width: "2.6", dash: null, halo: "4.4" },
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
    root.style.height = "auto";
    root.style.display = "block";

    const regions = Array.from(root.querySelectorAll<SVGGraphicsElement>("[data-region]"));
    const strokeFill = root.getAttribute("data-region-stroke") === "fill";
    for (const el of regions) {
      const key = el.getAttribute("data-region")!;
      const dkt = el.getAttribute("data-dkt");
      const parcelPaint = dkt && paintParcel ? paintParcel(dkt, key) : null;
      const p = parcelPaint ?? paint(key);
      el.style.fill = p.fill;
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

    // Rings: copies of the region elements drawn on top, so a neighbour
    // painted later never covers them. Draw order: invitro < significant < cover < hover < selected.
    root.querySelectorAll(`[${OVERLAY}]`).forEach((n) => n.remove());
    const overlay = document.createElementNS("http://www.w3.org/2000/svg", "g");
    overlay.setAttribute(OVERLAY, "");
    overlay.setAttribute("pointer-events", "none");
    // Insert the overlay first, so ring positions can be measured relative
    // to it (below).
    const firstLabel = root.querySelector("text[data-label-for]");
    root.insertBefore(overlay, firstLabel?.parentNode === root ? firstLabel : null);
    const overlayCtm = (overlay as unknown as SVGGraphicsElement).getCTM?.() ?? null;
    const order: RingStyle[] = ["invitro", "significant", "cover", "hover", "selected"];

    const appendRingForEl = (el: SVGGraphicsElement, style: RingStyle) => {
      const css = RING_CSS[style];
      const ring = el.cloneNode(false) as SVGGraphicsElement;
      ring.removeAttribute("data-outline");
      ring.removeAttribute("data-region");
      ring.removeAttribute("data-dkt");
      ring.removeAttribute("tabindex");
      ring.removeAttribute("role");
      ring.removeAttribute("aria-label");
      ring.removeAttribute("aria-pressed");
      ring.setAttribute("data-ring", style);
      ring.style.cssText = "";
      ring.style.fill = "none";
      ring.style.stroke = css.stroke;
      ring.style.strokeWidth = css.width;
      if (css.dash) ring.style.strokeDasharray = css.dash;
      ring.style.setProperty("vector-effect", "non-scaling-stroke");
      let halo: SVGGraphicsElement | null = null;
      if (css.halo) {
        halo = ring.cloneNode(false) as SVGGraphicsElement;
        halo.setAttribute("data-ring", `${style}-halo`);
        halo.style.stroke = IN_VITRO.halo;
        halo.style.strokeWidth = css.halo;
        halo.style.strokeLinejoin = "round";
      }
      // The overlay sits at the root; carry over any transform the original
      // inherits from its groups (e.g. an atlas drawn at its own scale).
      // Measured against the overlay group, not the <svg>: browsers disagree
      // on whether the outermost <svg>'s CTM includes its viewBox scaling,
      // and using it scaled the ring twice in some (it landed enlarged and
      // off the region). Overlay and original share the same viewport, so
      // that scaling cancels out here in every browser.
      const ctm = el.getCTM?.();
      if (ctm && overlayCtm) {
        const m = overlayCtm.inverse().multiply(ctm);
        ring.setAttribute("transform", `matrix(${m.a} ${m.b} ${m.c} ${m.d} ${m.e} ${m.f})`);
      }
      // Keep any clip-path an ancestor group applied.
      const clip = el.closest("[clip-path]")?.getAttribute("clip-path");
      if (clip && !ring.getAttribute("clip-path")) ring.setAttribute("clip-path", clip);
      if (halo) {
        if (ring.getAttribute("transform")) halo.setAttribute("transform", ring.getAttribute("transform")!);
        if (ring.getAttribute("clip-path")) halo.setAttribute("clip-path", ring.getAttribute("clip-path")!);
        overlay.appendChild(halo);
      }
      overlay.appendChild(ring);
    };

    type UnifiedRing =
      | { kind: "region"; key: string; style: RingStyle }
      | { kind: "parcel"; dkt: string; style: RingStyle };
    const unified: UnifiedRing[] = [
      ...rings.map((r) => ({ kind: "region" as const, key: r.key, style: r.style })),
      ...parcelRings.map((r) => ({ kind: "parcel" as const, dkt: r.dkt, style: r.style })),
    ].sort((a, b) => order.indexOf(a.style) - order.indexOf(b.style));

    for (const item of unified) {
      if (item.kind === "parcel") {
        const els = Array.from(
          root.querySelectorAll<SVGGraphicsElement>(`[data-dkt="${CSS.escape(item.dkt)}"]`),
        );
        for (const el of els) appendRingForEl(el, item.style);
      } else {
        // Ring a region along the file's merged outline (data-outline="<key>")
        // when it ships one, else along each of the region's pieces.
        const outline = root.querySelector<SVGGraphicsElement>(`[data-outline="${CSS.escape(item.key)}"]`);
        const sources = outline ? [outline] : regions.filter((r) => r.getAttribute("data-region") === item.key);
        for (const el of sources) appendRingForEl(el, item.style);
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
  }, [ready, svgText, drawing.title, paint, paintParcel, rings, parcelRings, selectedKey, showLabels]);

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
      style={{ aspectRatio: `${drawing.viewBox[0]} / ${drawing.viewBox[1]}`, width: "100%" }}
    />
  );
}
