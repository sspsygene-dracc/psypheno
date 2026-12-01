import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import SignificantRowsPage from "@/pages/significant-rows";

vi.mock("next/head", () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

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
    pathname: "/significant-rows",
    isReady: true,
    query: {},
    push: vi.fn(),
    replace: vi.fn(),
  }),
}));

vi.mock("@/components/Header", () => ({
  default: () => <header data-testid="header" />,
}));

vi.mock("@/components/Footer", () => ({
  default: () => <footer data-testid="footer" />,
}));

describe("SignificantRowsPage", () => {
  const originalFetch = globalThis.fetch;
  const originalMatchMedia = window.matchMedia;
  const originalIntersectionObserver = globalThis.IntersectionObserver;

  beforeEach(() => {
    globalThis.IntersectionObserver = vi.fn().mockImplementation(() => ({
      observe: vi.fn(),
      unobserve: vi.fn(),
      disconnect: vi.fn(),
    })) as unknown as typeof IntersectionObserver;

    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: true,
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
    globalThis.IntersectionObserver = originalIntersectionObserver;
    vi.restoreAllMocks();
  });

  it("renders 'rows' (not 'genes') in pagination, drops empty TOC groups on filter, and surfaces DatasetSection errors via role=alert", async () => {
    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/dataset-tables-with-pvalues") {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            tables: [
              {
                tableName: "tbl_ok",
                shortLabel: "OK",
                mediumLabel: "Table OK",
                longLabel: "Table OK",
                pvalueColumn: "pvalue",
                fdrColumn: "fdr",
                effectColumn: "log2fc",
                assay: ["rna_seq"],
                condition: ["cond_a"],
                organismKey: ["human"],
              },
              {
                tableName: "tbl_err",
                shortLabel: "ERR",
                mediumLabel: "Table Error",
                longLabel: "Table Error",
                pvalueColumn: "pvalue",
                fdrColumn: null,
                effectColumn: null,
                assay: ["behavior"],
                condition: ["cond_b"],
                organismKey: ["mouse"],
              },
            ],
            assayTypeLabels: { rna_seq: "RNA-seq", behavior: "Behavior" },
            conditionTypeLabels: { cond_a: "Cond A", cond_b: "Cond B" },
            organismTypeLabels: { human: "Human", mouse: "Mouse" },
          }),
        });
      }
      if (url.startsWith("/api/dataset-significant-rows")) {
        expect(init?.method ?? "GET").toBe("GET");
        const parsed = new URL(url, "http://localhost");
        const tableName = parsed.searchParams.get("tableName");
        const page = Number(parsed.searchParams.get("page") ?? "1");
        if (tableName === "tbl_err") {
          return Promise.resolve({ ok: false, status: 500 });
        }
        return Promise.resolve({
          ok: true,
          json: async () => ({
            rows: [{ gene: "TP53", pvalue: 0.001 }],
            totalRows: 15,
            displayColumns: ["gene", "pvalue"],
            scalarColumns: ["pvalue"],
            geneColumns: ["gene"],
            perturbedGeneColumns: [],
            pvalueColumn: "pvalue",
            fdrColumn: "fdr",
            fieldLabels: null,
            columnLabels: null,
            page,
          }),
        });
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    }) as typeof fetch;

    render(<SignificantRowsPage />);

    await waitFor(() => {
      expect(screen.getByText("Page 1 of 2 (15 rows)")).toBeInTheDocument();
    });
    expect(screen.getByRole("navigation", { name: "Pagination" })).toBeInTheDocument();
    expect(screen.queryByText(/15 genes/)).not.toBeInTheDocument();

    // Error section renders inline alert rather than silently returning null
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Failed to load significant rows: HTTP 500",
    );

    // Filter by FDR: tbl_err has no fdrColumn, so Behavior group drops from TOC and sections
    const filterSelect = screen.getByLabelText("Significance filter measure");
    fireEvent.change(filterSelect, { target: { value: "fdr" } });

    await waitFor(() => {
      expect(screen.queryByText("Table Error")).not.toBeInTheDocument();
    });
    expect(screen.getAllByText("Table OK").length).toBeGreaterThan(0);
  });

  it("resets DatasetSection page to 1 across regulation 'any' -> 'up' -> 'any' (no A->B->A resurrection)", async () => {
    const requestedPages: Array<{ regulation: string; page: number }> = [];

    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/dataset-tables-with-pvalues") {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            tables: [
              {
                tableName: "tbl_paged",
                shortLabel: "PAGED",
                mediumLabel: "Table Paged",
                longLabel: "Table Paged",
                pvalueColumn: "pvalue",
                fdrColumn: "fdr",
                effectColumn: "log2fc",
                assay: ["rna_seq"],
                condition: ["cond_a"],
                organismKey: ["human"],
              },
            ],
            assayTypeLabels: { rna_seq: "RNA-seq" },
            conditionTypeLabels: { cond_a: "Cond A" },
            organismTypeLabels: { human: "Human" },
          }),
        });
      }
      if (url.startsWith("/api/dataset-significant-rows")) {
        expect(init?.method ?? "GET").toBe("GET");
        const parsed = new URL(url, "http://localhost");
        const regulation = parsed.searchParams.get("regulation") ?? "any";
        const page = Number(parsed.searchParams.get("page") ?? "1");
        requestedPages.push({ regulation, page });
        return Promise.resolve({
          ok: true,
          json: async () => ({
            rows: [{ gene: `GENE_P${page}_${regulation}`, pvalue: 0.001 }],
            totalRows: 15,
            displayColumns: ["gene", "pvalue"],
            scalarColumns: ["pvalue"],
            geneColumns: ["gene"],
            perturbedGeneColumns: [],
            pvalueColumn: "pvalue",
            fdrColumn: "fdr",
            fieldLabels: null,
            columnLabels: null,
            page,
          }),
        });
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    }) as typeof fetch;

    render(<SignificantRowsPage />);

    await waitFor(() => {
      expect(screen.getByText("Page 1 of 2 (15 rows)")).toBeInTheDocument();
    });

    // Advance to page 2 under regulation="any"
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await waitFor(() => {
      expect(screen.getByText("Page 2 of 2 (15 rows)")).toBeInTheDocument();
    });

    // Switch to "up"
    fireEvent.click(screen.getByRole("radio", { name: "Up-regulated" }));
    await waitFor(() => {
      expect(screen.getByText("Page 1 of 2 (15 rows)")).toBeInTheDocument();
    });

    // Switch back to "any" ("All" under Regulation) -> must stay at page 1, NOT jump to page 2
    fireEvent.click(screen.getAllByRole("radio", { name: "All" })[0]);
    await waitFor(() => {
      expect(
        requestedPages.some((r) => r.regulation === "any" && r.page === 1),
      ).toBe(true);
      expect(screen.getByText("Page 1 of 2 (15 rows)")).toBeInTheDocument();
    });
    expect(requestedPages[requestedPages.length - 1]).toEqual({
      regulation: "any",
      page: 1,
    });
  });
});
