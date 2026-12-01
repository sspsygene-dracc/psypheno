import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import GeneResults from "@/components/GeneResults";
import type { TableResult } from "@/lib/table_result";
import type { SearchSuggestion } from "@/state/SearchSuggestion";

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

vi.mock("next/router", () => ({
  useRouter: () => ({
    pathname: "/",
    query: {},
    push: vi.fn(),
    replace: vi.fn(),
  }),
}));

vi.mock("next/dynamic", () => ({
  default: () => {
    return function MockVolcanoChart({ tableName }: { tableName: string }) {
      return <div data-testid={`volcano-chart-${tableName}`}>Mock Volcano</div>;
    };
  },
}));

function makeGene(id: number, symbol: string): SearchSuggestion {
  return {
    centralGeneId: id,
    searchQuery: symbol,
    displayLabel: symbol,
    humanSymbol: symbol,
    mouseSymbols: null,
    humanSynonyms: null,
    mouseSynonyms: null,
    datasetCount: 2,
    kind: "gene",
  };
}

function makeTableResult(overrides: Partial<TableResult> = {}): TableResult {
  return {
    tableName: "ds_volcano",
    mediumLabel: "Dataset Volcano",
    description: "Desc",
    assay: ["rna_seq"],
    organism: "Homo sapiens",
    displayColumns: ["gene", "log2fc", "pvalue"],
    scalarColumns: ["log2fc", "pvalue"],
    geneColumns: ["gene"],
    pvalueColumn: "pvalue",
    effectColumn: "log2fc",
    rows: [{ gene: "FOXG1", log2fc: 1.5, pvalue: 0.001 }],
    totalRows: 25,
    ...overrides,
  };
}

describe("GeneResults", () => {
  const originalFetch = globalThis.fetch;
  const originalMatchMedia = window.matchMedia;
  const originalScrollIntoView = Element.prototype.scrollIntoView;

  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    window.matchMedia = originalMatchMedia;
    Element.prototype.scrollIntoView = originalScrollIntoView;
    vi.restoreAllMocks();
  });

  it("keeps volcano plots collapsed by default and mounts chart only on toggle click", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        geneDescription: "Forebrain transcription factor",
        llmResult: null,
        combinedPvalues: null,
        contributingTables: [],
        orthologNotes: null,
      }),
    });
    globalThis.fetch = fetchMock as typeof fetch;

    render(
      <GeneResults
        geneDisplayName="FOXG1"
        data={[makeTableResult()]}
        assayTypeLabels={{ rna_seq: "RNA-seq" }}
        perturbedGene={null}
        targetGene={makeGene(1, "FOXG1")}
      />,
    );

    const volcanoBtn = screen.getByRole("button", {
      name: /Volcano plot \(log2fc vs p-value\)/,
    });
    expect(volcanoBtn).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("volcano-chart-ds_volcano")).not.toBeInTheDocument();

    fireEvent.click(volcanoBtn);
    expect(volcanoBtn).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("volcano-chart-ds_volcano")).toBeInTheDocument();

    fireEvent.click(volcanoBtn);
    expect(volcanoBtn).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("volcano-chart-ds_volcano")).not.toBeInTheDocument();
  });

  it("clears stale gene info and aborts in-flight combined-pvalues when gene selection changes, and handles page-fetch errors cleanly", async () => {
    const combinedSignals: AbortSignal[] = [];
    let callNum = 0;

    globalThis.fetch = vi.fn().mockImplementation((input, init?: RequestInit) => {
      const parsed = new URL(String(input), "http://localhost");
      if (parsed.pathname === "/api/combined-pvalues") {
        expect(init?.method ?? "GET").toBe("GET");
        callNum++;
        if (init?.signal) combinedSignals.push(init.signal);
        if (callNum === 1) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              geneDescription: "First gene description",
              llmResult: null,
              combinedPvalues: null,
              contributingTables: [],
              orthologNotes: null,
            }),
          });
        }
        // Keep second gene request pending or slow
        return new Promise(() => {});
      }
      if (parsed.pathname === "/api/gene-table-page") {
        expect(init?.method ?? "GET").toBe("GET");
        expect(parsed.searchParams.get("tableName")).toBe("ds_volcano");
        expect(parsed.searchParams.get("page")).toBe("2");
        expect(parsed.searchParams.get("perturbedCentralGeneId")).toBe("1");
        expect(parsed.searchParams.has("targetCentralGeneId")).toBe(false);
        return Promise.resolve({ ok: false, status: 500 });
      }
      return Promise.reject(new Error(`Unexpected fetch: ${input}`));
    }) as typeof fetch;

    const { rerender } = render(
      <GeneResults
        geneDisplayName="FOXG1"
        data={[makeTableResult()]}
        perturbedGene={makeGene(1, "FOXG1")}
        targetGene={null}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("First gene description")).toBeInTheDocument();
    });

    // Trigger a failing page fetch — must show error without throwing TypeError
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await waitFor(() => {
      expect(screen.getByText(/Failed to load page/)).toBeInTheDocument();
    });

    // Switch perturbed gene: stale description must vanish immediately
    rerender(
      <GeneResults
        geneDisplayName="TBR1"
        data={[makeTableResult()]}
        perturbedGene={makeGene(2, "TBR1")}
        targetGene={null}
      />,
    );
    expect(screen.queryByText("First gene description")).not.toBeInTheDocument();
    expect(combinedSignals.length).toBeGreaterThanOrEqual(2);
  });

  it("renders Perturbed and Target GeneSidePanels and datasetHref link with Pagination bar", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        geneDescription: "Gene desc",
        llmResult: null,
        combinedPvalues: null,
        contributingTables: [],
        orthologNotes: null,
      }),
    }) as typeof fetch;

    render(
      <GeneResults
        geneDisplayName="FOXG1 → BDNF"
        data={[makeTableResult({ shortLabel: "My Dataset" })]}
        perturbedGene={makeGene(1, "FOXG1")}
        targetGene={makeGene(2, "BDNF")}
      />,
    );

    expect(screen.getByText("Perturbed")).toBeInTheDocument();
    expect(screen.getByText("gene: FOXG1")).toBeInTheDocument();
    expect(screen.getByText("Target")).toBeInTheDocument();
    expect(screen.getByText("gene: BDNF")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /View full data table/ }),
    ).toHaveAttribute("href", "/full-datasets?open=My_Dataset");
    expect(screen.getByRole("navigation", { name: /Pagination/ })).toBeInTheDocument();
    expect(screen.getByText(/Showing rows 1/)).toBeInTheDocument();
  });
});
