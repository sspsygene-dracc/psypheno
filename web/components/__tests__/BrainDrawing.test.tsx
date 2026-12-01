import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { useCallback, useMemo, useState } from "react";
import BrainDrawing, { type RegionPaint, type Ring } from "@/components/regions/BrainDrawing";
import type { RegionDrawing } from "@/lib/region-drawings";

const SAMPLE_SVG = `
<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">
  <path data-region="frontal" d="M10 10 H50 V50 H10 Z" />
  <text data-label-for="frontal" x="30" y="30">Frontal</text>
</svg>
`;

function makeDrawing(src: string): RegionDrawing {
  return {
    key: "lateral",
    label: "Lateral",
    title: "Test Brain Drawing",
    src,
    viewBox: [100, 100],
    caption: "Test caption",
  };
}

describe("BrainDrawing", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    if (!globalThis.CSS || typeof globalThis.CSS.escape !== "function") {
      (globalThis as unknown as { CSS: { escape: (s: string) => string } }).CSS = {
        escape: (s: string) => s,
      };
    }
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("renders without optional onHover, paints region attributes/rings, and fires onSelect on click & Enter/Space", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      text: async () => SAMPLE_SVG,
    }) as typeof fetch;

    const onSelect = vi.fn();
    const paint = (key: string): RegionPaint => ({
      fill: "#dbeafe",
      ink: "#1f2937",
      countText: key === "frontal" ? "4" : "0",
      ariaLabel: "Frontal cortex: 4 datasets",
    });

    render(
      <BrainDrawing
        drawing={makeDrawing("/regions/test-brain-1.svg")}
        paint={paint}
        rings={[{ key: "frontal", style: "selected" }]}
        selectedKey="frontal"
        onSelect={onSelect}
      />,
    );

    const regionBtn = await screen.findByRole("button", {
      name: "Frontal cortex: 4 datasets",
    });
    expect(regionBtn).toHaveAttribute("aria-pressed", "true");
    expect(regionBtn).toHaveAttribute("tabindex", "0");
    expect(document.querySelector('[data-ring="selected"]')).toBeInTheDocument();
    expect(document.querySelector("text[data-label-for='frontal']")?.textContent).toBe(
      "Frontal (4)",
    );

    // Move / leave / blur without onHover must not throw
    fireEvent.mouseMove(regionBtn);
    fireEvent.mouseLeave(regionBtn.closest("div")!);
    fireEvent.blur(regionBtn);

    fireEvent.click(regionBtn);
    fireEvent.keyDown(regionBtn, { key: "Enter" });
    fireEvent.keyDown(regionBtn, { key: " " });
    expect(onSelect).toHaveBeenCalledTimes(3);
    expect(onSelect).toHaveBeenNthCalledWith(1, "frontal");
    expect(onSelect).toHaveBeenNthCalledWith(2, "frontal");
    expect(onSelect).toHaveBeenNthCalledWith(3, "frontal");
  });

  it("does not re-run paint on unrelated parent re-renders when paint/rings are memoized", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      text: async () => SAMPLE_SVG,
    }) as typeof fetch;

    const paintCalls = vi.fn();
    const drawing = makeDrawing("/regions/test-brain-2.svg");

    function ParentHarness() {
      const [unrelated, setUnrelated] = useState(0);
      const rings = useMemo<readonly Ring[]>(() => [], []);
      const paint = useCallback((key: string): RegionPaint => {
        paintCalls(key);
        return {
          fill: "#f3f4f6",
          ink: "#1f2937",
          countText: "1",
          ariaLabel: `${key}: 1 dataset`,
        };
      }, []);

      return (
        <div>
          <button type="button" onClick={() => setUnrelated((c) => c + 1)}>
            Bump {unrelated}
          </button>
          <BrainDrawing
            drawing={drawing}
            paint={paint}
            rings={rings}
            selectedKey={null}
            onSelect={vi.fn()}
          />
        </div>
      );
    }

    render(<ParentHarness />);
    await waitFor(() => {
      expect(paintCalls).toHaveBeenCalled();
    });
    const initialCalls = paintCalls.mock.calls.length;

    fireEvent.click(screen.getByRole("button", { name: "Bump 0" }));
    expect(screen.getByRole("button", { name: "Bump 1" })).toBeInTheDocument();
    expect(paintCalls).toHaveBeenCalledTimes(initialCalls);
  });
});
