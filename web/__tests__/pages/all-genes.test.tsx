import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import AllGenes from "@/pages/all-genes";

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

vi.mock("@/components/Header", () => ({
  default: () => <header data-testid="header" />,
}));

vi.mock("@/components/Footer", () => ({
  default: () => <footer data-testid="footer" />,
}));

function makeRow(id: number, symbol: string) {
  return {
    centralGeneId: id,
    searchQuery: symbol,
    displayLabel: symbol,
    humanSymbol: symbol,
    mouseSymbols: null,
    humanSynonyms: null,
    mouseSynonyms: null,
    datasetCount: 5,
    kind: "gene",
  };
}

describe("AllGenes page", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("renders valid ARIA table semantics and resets page to 1 when pageSize changes", async () => {
    const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      const page = Number(url.searchParams.get("page") ?? "1");
      const pageSize = Number(url.searchParams.get("pageSize") ?? "50");
      return Promise.resolve({
        ok: true,
        json: async () => ({
          genes: [makeRow(page, `GENE_${page}_${pageSize}`)],
          page,
          pageSize,
          total: 250,
          totalPages: Math.ceil(250 / pageSize),
          query: "",
        }),
      });
    });
    globalThis.fetch = fetchMock as typeof fetch;

    render(<AllGenes />);

    await waitFor(() => {
      expect(screen.getByRole("table", { name: "All genes" })).toBeInTheDocument();
    });

    const headers = screen.getAllByRole("columnheader");
    expect(headers).toHaveLength(5);
    expect(headers[0]).toHaveAttribute("aria-sort", "none");
    expect(headers[4]).toHaveAttribute("aria-sort", "descending");
    expect(screen.getByLabelText("Search genes, symbols, or synonyms")).toBeInTheDocument();

    // Navigate to page 2
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await waitFor(() => {
      expect(screen.getByText(/Showing page 2 of 5/)).toBeInTheDocument();
    });

    // Change Rows per page to 25 — must reset page back to 1
    const sizeSelect = screen.getByLabelText("Rows per page");
    fireEvent.change(sizeSelect, { target: { value: "25" } });

    await waitFor(() => {
      expect(screen.getByText(/Showing page 1 of 10/)).toBeInTheDocument();
    });
    const lastUrl = String(fetchMock.mock.calls[fetchMock.mock.calls.length - 1][0]);
    expect(lastUrl).toContain("page=1");
    expect(lastUrl).toContain("pageSize=25");
  });
});
