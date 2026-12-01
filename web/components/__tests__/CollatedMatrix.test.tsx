import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import CollatedMatrix from "@/components/CollatedMatrix";
import { MatrixMethods } from "@/components/matrix/MatrixMethods";
import { TablesFilterNote } from "@/components/matrix/TablesFilterNote";
import {
  collatedValueText,
  describeCellValue,
  fmtStat,
  fmtValue,
  formatCellAnnouncement,
  hasInferredCells,
  hasSharedCells,
  inferredValueText,
  summaryValueText,
} from "@/lib/matrix-formatters";
import type {
  CollatedMatrixResponse,
  MatrixColumn,
  MatrixGeneRow,
  MatrixSection,
} from "@/lib/collated-matrix-types";

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
    [key: string]: unknown;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const sections: MatrixSection[] = [
  { key: "expression", label: "RNA expression", span: 2 },
];

const columns: MatrixColumn[] = [
  {
    section: "expression",
    key: "col:ds1:10",
    label: "TARGET1",
    metric: "neglog_q",
    columnIsGene: true,
    nSigGroups: 2,
    sourceTable: "ds1",
    sourceLabel: "Doe 2026",
    sourceMediumLabel: "Doe 2026 RNA",
    sourceCitation: null,
  },
  {
    section: "expression",
    key: "col:ds1:11",
    label: "TARGET2",
    metric: "neglog_q",
    columnIsGene: true,
    nSigGroups: 1,
    sourceTable: "ds1",
    sourceLabel: "Doe 2026",
    sourceMediumLabel: "Doe 2026 RNA",
    sourceCitation: null,
  },
];

const genes: MatrixGeneRow[] = [
  {
    centralGeneId: 1,
    humanSymbol: "FOXG1",
    cells: {
      "col:ds1:10": { value: 2.5 },
      "col:ds1:11": { value: 0.4 },
    },
  },
  {
    centralGeneId: 2,
    humanSymbol: "TBR1",
    cells: {
      "col:ds1:10": { value: 1.2 },
    },
  },
];

describe("CollatedMatrix", () => {
  const originalGetContext = HTMLCanvasElement.prototype.getContext;
  const originalResizeObserver = globalThis.ResizeObserver;
  const originalRaf = globalThis.requestAnimationFrame;
  const originalPath2D = globalThis.Path2D;

  beforeEach(() => {
    globalThis.Path2D = class MockPath2D {
      moveTo() {}
      lineTo() {}
      rect() {}
      arc() {}
      closePath() {}
    } as unknown as typeof Path2D;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    }) as typeof requestAnimationFrame;

    globalThis.ResizeObserver = vi.fn().mockImplementation(() => ({
      observe: vi.fn(),
      unobserve: vi.fn(),
      disconnect: vi.fn(),
    })) as unknown as typeof ResizeObserver;

    HTMLCanvasElement.prototype.getContext = vi.fn().mockImplementation(() => ({
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      strokeRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      closePath: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      arc: vi.fn(),
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  });

  afterEach(() => {
    cleanup();
    HTMLCanvasElement.prototype.getContext = originalGetContext;
    globalThis.ResizeObserver = originalResizeObserver;
    globalThis.requestAnimationFrame = originalRaf;
    globalThis.Path2D = originalPath2D;
    vi.restoreAllMocks();
  });

  it("supports keyboard cell traversal, Enter to open popover with focus move, and Escape/close-button focus return", () => {
    render(
      <CollatedMatrix
        sections={sections}
        columns={columns}
        genes={genes}
        metricDomains={{ neglog_q: [0, 5] }}
        bandsVisible={true}
        onToggleHide={vi.fn()}
      />,
    );

    const canvas = screen.getByRole("application", {
      name: /Cross-modality heatmap: 2 perturbed genes by 2 measurement columns/,
    });
    expect(canvas).toHaveAttribute("tabindex", "0");
    expect(canvas).toHaveAttribute("aria-roledescription", "interactive heatmap");

    // Focus initializes cell (0,0) and announces it
    fireEvent.focus(canvas);
    const live = document.querySelector('[aria-live="polite"]')!;
    expect(live.textContent).toContain("FOXG1 (perturbed) × TARGET1 (measured)");

    // ArrowRight moves to TARGET2, ArrowDown moves to TBR1
    fireEvent.keyDown(canvas, { key: "ArrowRight" });
    expect(live.textContent).toContain("FOXG1 (perturbed) × TARGET2 (measured)");
    fireEvent.keyDown(canvas, { key: "ArrowDown" });
    expect(live.textContent).toContain("TBR1 (perturbed) × TARGET2 (measured)");

    // ArrowLeft back to TARGET1 and Enter opens the popover & focuses close button
    fireEvent.keyDown(canvas, { key: "ArrowLeft" });
    fireEvent.keyDown(canvas, { key: "Enter" });

    const dialog = screen.getByRole("dialog", { name: "Cell value" });
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveTextContent("TBR1");
    expect(dialog).toHaveTextContent("TARGET1");
    const closeBtn = screen.getByRole("button", { name: "Close cell details" });
    expect(document.activeElement).toBe(closeBtn);

    // Escape closes popover and returns focus to canvas
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Cell value" })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(canvas);

    // Re-open with Space and verify arrow keys keep moving the open popover
    fireEvent.keyDown(canvas, { key: " " });
    const closeBtnAgain = screen.getByRole("button", { name: "Close cell details" });
    expect(document.activeElement).toBe(closeBtnAgain);
    // Focus is now on the popover close button; ArrowRight + ArrowUp move selection & popover
    fireEvent.keyDown(closeBtnAgain, { key: "ArrowRight" });
    expect(screen.getByRole("dialog", { name: "Cell value" })).toHaveTextContent("TBR1");
    expect(screen.getByRole("dialog", { name: "Cell value" })).toHaveTextContent("TARGET2");
    fireEvent.keyDown(closeBtnAgain, { key: "ArrowUp" });
    expect(screen.getByRole("dialog", { name: "Cell value" })).toHaveTextContent("FOXG1");
    expect(screen.getByRole("dialog", { name: "Cell value" })).toHaveTextContent("TARGET2");

    // Close with the explicit close button and verify focus returns to canvas
    fireEvent.click(closeBtnAgain);
    expect(screen.queryByRole("dialog", { name: "Cell value" })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(canvas);
  });

  it("resets selection when columns/genes props change", () => {
    const { rerender } = render(
      <CollatedMatrix
        sections={sections}
        columns={columns}
        genes={genes}
        metricDomains={{ neglog_q: [0, 5] }}
        bandsVisible={true}
        onToggleHide={vi.fn()}
      />,
    );

    const canvas = screen.getByRole("application");
    fireEvent.focus(canvas);
    fireEvent.keyDown(canvas, { key: "Enter" });
    expect(screen.getByRole("dialog", { name: "Cell value" })).toBeInTheDocument();

    rerender(
      <CollatedMatrix
        sections={sections}
        columns={columns}
        genes={[genes[0]]}
        metricDomains={{ neglog_q: [0, 5] }}
        bandsVisible={true}
        onToggleHide={vi.fn()}
      />,
    );
    expect(screen.queryByRole("dialog", { name: "Cell value" })).not.toBeInTheDocument();
  });

  it("keeps popover closed when switching c1 -> c2 -> same c1 reference (no A->B->A resurrection)", () => {
    const altColumns: MatrixColumn[] = [columns[0]];
    const altGenes: MatrixGeneRow[] = [genes[0]];

    const { rerender } = render(
      <CollatedMatrix
        sections={sections}
        columns={columns}
        genes={genes}
        metricDomains={{ neglog_q: [0, 5] }}
        bandsVisible={true}
        onToggleHide={vi.fn()}
      />,
    );

    const canvas = screen.getByRole("application");
    fireEvent.focus(canvas);
    fireEvent.keyDown(canvas, { key: "Enter" });
    expect(screen.getByRole("dialog", { name: "Cell value" })).toBeInTheDocument();

    rerender(
      <CollatedMatrix
        sections={sections}
        columns={altColumns}
        genes={altGenes}
        metricDomains={{ neglog_q: [0, 5] }}
        bandsVisible={true}
        onToggleHide={vi.fn()}
      />,
    );
    expect(screen.queryByRole("dialog", { name: "Cell value" })).not.toBeInTheDocument();

    rerender(
      <CollatedMatrix
        sections={sections}
        columns={columns}
        genes={genes}
        metricDomains={{ neglog_q: [0, 5] }}
        bandsVisible={true}
        onToggleHide={vi.fn()}
      />,
    );
    expect(screen.queryByRole("dialog", { name: "Cell value" })).not.toBeInTheDocument();
  });

  it("supports Home/End and Ctrl+Home/Ctrl+End keyboard traversal", () => {
    render(
      <CollatedMatrix
        sections={sections}
        columns={columns}
        genes={genes}
        metricDomains={{ neglog_q: [0, 5] }}
        bandsVisible={true}
        onToggleHide={vi.fn()}
      />,
    );

    const canvas = screen.getByRole("application");
    fireEvent.focus(canvas);
    const live = document.querySelector('[aria-live="polite"]')!;

    fireEvent.keyDown(canvas, { key: "End" });
    expect(live.textContent).toContain("FOXG1 (perturbed) × TARGET2 (measured)");

    fireEvent.keyDown(canvas, { key: "Home" });
    expect(live.textContent).toContain("FOXG1 (perturbed) × TARGET1 (measured)");

    fireEvent.keyDown(canvas, { key: "End", ctrlKey: true });
    expect(live.textContent).toContain("TBR1 (perturbed) × TARGET2 (measured)");

    fireEvent.keyDown(canvas, { key: "Home", ctrlKey: true });
    expect(live.textContent).toContain("FOXG1 (perturbed) × TARGET1 (measured)");
  });

  it("opens PhenotypeContains dialog, focuses close button, and closes on Escape", () => {
    const phenoSections: MatrixSection[] = [
      { key: "phenotype", label: "Phenotypes", span: 1 },
    ];
    const phenoCols: MatrixColumn[] = [
      {
        section: "phenotype",
        key: "col:phenotype:99",
        label: "Locomotor behavior",
        metric: "frac_sig",
        columnIsGene: false,
        nSigGroups: 2,
        sourceTable: "collated",
        sourceLabel: "2 studies",
        sourceMediumLabel: "2 studies",
        sourceCitation: null,
        contains: [
          { column: "distance_moved", source: "Study A" },
          { column: "velocity", source: "Study B" },
        ],
      },
    ];

    render(
      <CollatedMatrix
        sections={phenoSections}
        columns={phenoCols}
        genes={genes}
        metricDomains={{ frac_sig: [0, 1] }}
        bandsVisible={false}
        onToggleHide={vi.fn()}
      />,
    );

    const trigger = screen.getByRole("button", { name: /Locomotor behavior \(2\)/ });
    fireEvent.click(trigger);

    const dialog = screen.getByRole("dialog", {
      name: "What Locomotor behavior combines",
    });
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveTextContent("distance_moved");
    expect(dialog).toHaveTextContent("velocity");

    const closeBtn = screen.getByRole("button", { name: "Close column measures" });
    expect(document.activeElement).toBe(closeBtn);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.queryByRole("dialog", { name: "What Locomotor behavior combines" }),
    ).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });

  it("flips cell popover upward when placed near the bottom edge and repositions via ResizeObserver", () => {
    let popResizeCb: ResizeObserverCallback | null = null;
    globalThis.ResizeObserver = vi.fn().mockImplementation((cb: ResizeObserverCallback) => {
      popResizeCb = cb;
      return {
        observe: vi.fn(),
        unobserve: vi.fn(),
        disconnect: vi.fn(),
      };
    }) as unknown as typeof ResizeObserver;

    const { container } = render(
      <CollatedMatrix
        sections={sections}
        columns={columns}
        genes={genes}
        metricDomains={{ neglog_q: [0, 5] }}
        bandsVisible={true}
        onToggleHide={vi.fn()}
      />,
    );

    const root = container.firstElementChild as HTMLElement;
    Object.defineProperty(root, "clientWidth", { value: 600, configurable: true });
    Object.defineProperty(root, "clientHeight", { value: 260, configurable: true });

    const canvas = screen.getByRole("application");
    const scroller = canvas.parentElement as HTMLElement;
    Object.defineProperty(scroller, "clientWidth", { value: 480, configurable: true });
    Object.defineProperty(scroller, "clientHeight", { value: 200, configurable: true });

    const dialog = container.querySelector('[aria-label="Cell value"]') as HTMLElement;
    Object.defineProperty(dialog, "offsetWidth", { value: 200, configurable: true });
    Object.defineProperty(dialog, "offsetHeight", { value: 140, configurable: true });

    fireEvent.focus(canvas);
    fireEvent.keyDown(canvas, { key: "ArrowDown" });
    fireEvent.keyDown(canvas, { key: "Enter" });

    expect(screen.getByRole("dialog", { name: "Cell value" })).toBe(dialog);

    // Trigger ResizeObserver callback on the popover
    expect(popResizeCb).not.toBeNull();
    popResizeCb!([], {} as ResizeObserver);

    // headerH (228) + cellY (17) + ROW_H (17) + popH (140) > rootH (260) - 4,
    // so it flips upward: max(4, 228 + 17 - 140) = 105px (< 228px).
    const topPx = parseFloat(dialog.style.top);
    expect(topPx).toBeLessThan(228);
  });
});

describe("matrix-formatters & matrix helper components", () => {
  it("formats cell values, summaries, inferred, and collated cells", () => {
    expect(fmtStat(null)).toBe("—");
    expect(fmtStat(0.0002)).toBe("2.0e-4");
    expect(fmtValue("neglog_q", 20)).toContain("FDR ≤ 1e-20");
    expect(fmtValue("neglog_p", 0.5)).toContain("p ≥ 0.1");

    expect(
      summaryValueText(
        { ...columns[0], metric: "sig_readouts", baseMetric: "neglog_q", sigRule: "nominal_p<0.05" },
        { value: 1, nSig: 3, nMeasured: 10, best: 4 },
      ),
    ).toContain("3 of 10 readouts significant (nominal p < 0.05)");

    expect(inferredValueText({ value: 0, inferred: "library" })).toContain(
      "assumed tested, not significant",
    );
    expect(
      collatedValueText({ value: 0.5, k: 2, n: 4, nUp: 2, nDown: 0 }, "agreement"),
    ).toContain("significant studies agree on direction");

    expect(describeCellValue(columns[0], undefined, false, "direction")).toBe("No data");
    expect(formatCellAnnouncement(genes[0], columns[0], false, "direction")).toContain(
      "FOXG1 (perturbed) × TARGET1 (measured)",
    );

    const baseMeta: CollatedMatrixResponse["meta"] = {
      mode: "expanded",
      colsPerDataset: 25,
      minSigGroupsFloor: 2,
      metrics: [],
      expandedColumnCount: 2,
      expandedColumnsAvailable: 2,
      expandedColumnsTruncated: false,
      materializeTopM: 200,
      materialized: true,
      builtAt: null,
      summaryAvailable: true,
      collatedAvailable: true,
    };
    const mockResp: CollatedMatrixResponse = {
      meta: baseMeta,
      sections,
      columns,
      genes: [
        {
          centralGeneId: 1,
          humanSymbol: "FOXG1",
          cells: {
            "col:ds1:10": { value: 0, inferred: "screen" },
            "col:ds1:11": { value: 2, sharedWith: "Other Study" },
          },
        },
      ],
    };
    expect(hasInferredCells(mockResp)).toBe(true);
    expect(hasSharedCells(mockResp)).toBe(true);
  });

  it("renders MatrixMethods with updated coarse region prose and No anatomy note", () => {
    const mockResp: CollatedMatrixResponse = {
      meta: {
        mode: "expanded",
        colsPerDataset: 25,
        minSigGroupsFloor: 2,
        metrics: [],
        expandedColumnCount: 2,
        expandedColumnsAvailable: 2,
        expandedColumnsTruncated: false,
        materializeTopM: 200,
        materialized: true,
        builtAt: null,
        summaryAvailable: true,
        collatedAvailable: true,
      },
      sections,
      columns,
      genes,
    };
    const { container } = render(<MatrixMethods data={mockResp} />);
    expect(container.textContent).toContain("cerebral cortex");
    expect(container.textContent).toContain("other forebrain");
    expect(container.textContent).toContain("brain (whole or unspecified)");
    expect(container.textContent).toContain("whole organism");
    expect(container.textContent).toContain("No anatomy");
    expect(container.textContent).not.toContain("non-brain tissue");
  });

  it("renders TablesFilterNote for /matrix?tables=...", () => {
    render(
      <TablesFilterNote
        tables={new Set(["ds1", "missing_ds"])}
        allColumns={columns}
        collated={false}
      />,
    );
    const note = screen.getByRole("note");
    expect(note).toHaveTextContent("Showing 1 of 1 datasets");
    expect(note).toHaveTextContent("Not in the matrix: missing_ds.");
    expect(screen.getByRole("link", { name: "Show all datasets" })).toHaveAttribute(
      "href",
      "/matrix",
    );
  });
});
