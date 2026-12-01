import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, within, cleanup } from "@testing-library/react";
import FullDatasets from "@/pages/full-datasets";

const mockReplace = vi.fn();
let mockQuery: Record<string, string> = {};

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
    pathname: "/full-datasets",
    isReady: true,
    query: mockQuery,
    push: vi.fn(),
    replace: mockReplace,
  }),
}));

vi.mock("@/components/Header", () => ({
  default: () => <header data-testid="header" />,
}));

vi.mock("@/components/Footer", () => ({
  default: () => <footer data-testid="footer" />,
}));

const sampleDatasets = [
  {
    table_name: "ds_no_short",
    short_label: null,
    medium_label: "Dataset Without Short Label",
    long_label: "Dataset Without Short Label Long",
    description: "Desc",
    gene_columns: "gene",
    gene_species: "human",
    display_columns: "gene,pvalue",
    scalar_columns: "pvalue",
    link_tables: null,
    links: [],
    categories: null,
    source: "Test",
    assay: "rna_seq",
    organism: "Homo sapiens",
    publication_first_author: null,
    publication_last_author: null,
    publication_author_count: null,
    publication_year: 2026,
    publication_journal: null,
    publication_doi: null,
    destinations: ["dev", "int", "prod"],
    anatomy: [
      { id: "UBERON:1", label: "R1" },
      { id: "UBERON:2", label: "R2" },
      { id: "UBERON:3", label: "R3" },
      { id: "UBERON:4", label: "R4" },
      { id: "UBERON:5", label: "R5" },
    ],
  },
];

describe("FullDatasets page", () => {
  const originalFetch = globalThis.fetch;
  const originalScrollIntoView = Element.prototype.scrollIntoView;

  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    mockQuery = {};
    mockReplace.mockReset();
    mockReplace.mockImplementation((url: { query?: Record<string, string> }) => {
      mockQuery = { ...(url?.query ?? {}) };
      return Promise.resolve(true);
    });
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    Element.prototype.scrollIntoView = originalScrollIntoView;
    vi.restoreAllMocks();
  });

  it("renders combobox ARIA attributes, non-nested options, table_name ?select= fallback, and accurate last-page row range", async () => {
    const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/full-datasets") {
        return Promise.resolve({
          ok: true,
          json: async () => ({ datasets: sampleDatasets }),
        });
      }
      if (url.startsWith("/api/dataset-data?")) {
        const parsed = new URL(url, "http://localhost");
        const page = Number(parsed.searchParams.get("page") ?? "1");
        const rows =
          page === 2
            ? [{ gene: "G11", pvalue: 0.01 }, { gene: "G12", pvalue: 0.02 }, { gene: "G13", pvalue: 0.03 }]
            : Array.from({ length: 10 }, (_, i) => ({
                gene: `G${i + 1}`,
                pvalue: 0.001 * (i + 1),
              }));
        return Promise.resolve({
          ok: true,
          json: async () => ({
            tableName: "ds_no_short",
            shortLabel: null,
            mediumLabel: "Dataset Without Short Label",
            longLabel: "Dataset Without Short Label Long",
            description: "Desc",
            organism: "Homo sapiens",
            source: "Test",
            links: [],
            categories: [],
            assay: ["rna_seq"],
            fieldLabels: null,
            columnLabels: null,
            publication: null,
            displayColumns: ["gene", "pvalue"],
            scalarColumns: ["pvalue"],
            geneColumns: ["gene"],
            perturbedGeneColumns: [],
            pvalueColumn: "pvalue",
            fdrColumn: null,
            rows,
            totalRows: 13,
            page,
            pageSize: 10,
            totalPages: 2,
            sortBy: "pvalue",
            sortMode: "asc",
          }),
        });
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });
    globalThis.fetch = fetchMock as typeof fetch;

    render(<FullDatasets />);

    const combobox = await screen.findByRole("combobox", { name: "Find a dataset" });
    expect(combobox).toHaveAttribute("aria-autocomplete", "list");
    expect(combobox).toHaveAttribute("aria-expanded", "false");

    await waitFor(() => {
      expect(combobox.getAttribute("placeholder")).toContain("Search 1 datasets");
    });

    fireEvent.focus(combobox);
    expect(combobox).toHaveAttribute("aria-expanded", "true");
    expect(combobox).toHaveAttribute("aria-controls", "dataset-picker-listbox");
    expect(combobox).toHaveAttribute("aria-activedescendant", "dataset-opt-ds_no_short");

    const listbox = screen.getByRole("listbox", { name: "Datasets" });
    const option = within(listbox).getByRole("option");
    expect(option.tagName).toBe("DIV");
    expect(option.querySelector("button")).toBeNull();

    // Select via Enter -> ?select=ds_no_short even when short_label is null
    fireEvent.keyDown(combobox, { key: "Enter" });

    await waitFor(() => {
      expect(screen.getByText("Showing rows 1–10 of 13")).toBeInTheDocument();
    });
    expect(mockReplace).toHaveBeenCalledWith(
      { pathname: "/full-datasets", query: { select: "ds_no_short" } },
      undefined,
      { shallow: true },
    );

    // Move to last page (13 total, pageSize=10, 3 rows on page 2 -> 11–13 of 13)
    const nextBtn = screen.getByRole("button", { name: "Next" });
    // Verify Pagination DOM contract: page buttons sit inside a <div> immediately preceding Next
    const prevDiv = nextBtn.previousElementSibling;
    expect(prevDiv?.tagName).toBe("DIV");
    expect(prevDiv?.querySelectorAll("button").length).toBeGreaterThan(0);

    fireEvent.click(nextBtn);
    await waitFor(() => {
      expect(screen.getByText("Showing rows 11–13 of 13")).toBeInTheDocument();
    });

    // Clear selected dataset button resets selection and URL
    fireEvent.click(screen.getByRole("button", { name: "Clear selected dataset" }));
    await waitFor(() => {
      expect(mockReplace).toHaveBeenCalledWith(
        { pathname: "/full-datasets", query: {} },
        undefined,
        { shallow: true },
      );
    });
  });

  it("hydrates from ?open=, resets highlight on query change, and supports keyboard nav", async () => {
    const twoDatasets = [
      ...sampleDatasets,
      {
        ...sampleDatasets[0],
        table_name: "alpha_ds",
        short_label: "Alpha Study",
        medium_label: "Alpha Study Medium",
        long_label: "Alpha Study Long",
      },
    ];
    mockQuery = { open: "Alpha_Study" };
    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/full-datasets") {
        return Promise.resolve({
          ok: true,
          json: async () => ({ datasets: twoDatasets }),
        });
      }
      if (url.startsWith("/api/dataset-data?")) {
        const parsed = new URL(url, "http://localhost");
        const tableName = parsed.searchParams.get("tableName");
        return Promise.resolve({
          ok: true,
          json: async () => ({
            tableName,
            shortLabel: tableName === "alpha_ds" ? "Alpha Study" : null,
            mediumLabel:
              tableName === "alpha_ds"
                ? "Alpha Study Medium"
                : "Dataset Without Short Label",
            longLabel: null,
            description: "Desc",
            organism: "Homo sapiens",
            source: "Test",
            links: [],
            categories: [],
            assay: ["rna_seq"],
            fieldLabels: null,
            columnLabels: null,
            publication: null,
            displayColumns: ["gene"],
            rows: [{ gene: "SHANK3" }],
            totalRows: 1,
            page: 1,
            pageSize: 10,
            totalPages: 1,
          }),
        });
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    }) as typeof fetch;

    render(<FullDatasets />);

    await waitFor(() => {
      expect(screen.getByText("Showing all 1 rows")).toBeInTheDocument();
    });
    expect(mockReplace).toHaveBeenCalledWith(
      { pathname: "/full-datasets", query: { select: "Alpha_Study" } },
      undefined,
      { shallow: true },
    );

    const combobox = screen.getByRole("combobox", { name: "Find a dataset" });
    fireEvent.focus(combobox);
    expect(combobox).toHaveAttribute("aria-activedescendant", "dataset-opt-alpha_ds");

    fireEvent.keyDown(combobox, { key: "ArrowDown" });
    expect(combobox).toHaveAttribute("aria-activedescendant", "dataset-opt-ds_no_short");

    // Typing resets highlight to 0 (first match)
    fireEvent.change(combobox, { target: { value: "Without" } });
    expect(combobox).toHaveAttribute("aria-activedescendant", "dataset-opt-ds_no_short");

    fireEvent.change(combobox, { target: { value: "" } });
    expect(combobox).toHaveAttribute("aria-activedescendant", "dataset-opt-alpha_ds");
  });
});
