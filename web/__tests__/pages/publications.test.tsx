import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import PublicationsPage from "@/pages/publications";
import type { PublicationEntry } from "@/pages/api/publications";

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
    pathname: "/publications",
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

function makeDataset(tableName: string, destinations: string[]) {
  return {
    table_name: tableName,
    short_label: tableName,
    medium_label: tableName,
    long_label: tableName,
    description: "Description",
    gene_columns: "gene",
    gene_species: "human",
    display_columns: "gene",
    scalar_columns: "",
    link_tables: null,
    links: [],
    categories: null,
    source: "Lab A",
    assay: "rna_seq",
    organism: "Homo sapiens",
    publication_first_author: "Doe",
    publication_last_author: "Smith",
    publication_author_count: 2,
    publication_year: 2026,
    publication_journal: "Nature",
    publication_doi: "10.1000/test",
    destinations,
    anatomy: [
      { id: "UBERON:1", label: "R1" },
      { id: "UBERON:2", label: "R2" },
      { id: "UBERON:3", label: "R3" },
      { id: "UBERON:4", label: "R4" },
      { id: "UBERON:5", label: "R5" },
    ],
  };
}

const samplePubs: PublicationEntry[] = [
  {
    doi: "10.1000/mixed-nonprod",
    pmid: "12345",
    title: "Multi-table restricted paper",
    year: 2026,
    journal: "Nature",
    firstAuthor: "Doe",
    lastAuthor: "Smith",
    authorCount: 2,
    authors: [
      "Jane Doe",
      "Second Author",
      "Third Author",
      "Hidden Middle",
      "Alice Smith",
    ],
    organisms: ["Homo sapiens"],
    assays: ["rna_seq"],
    sspsygeneGrants: [],
    modelSystems: [],
    anatomy: [],
    tables: [
      {
        tableName: "tbl_dev_only",
        label: "Table Dev Only",
        organism: "Homo sapiens",
        links: [],
        dataset: makeDataset("tbl_dev_only", ["dev"]),
      },
      {
        tableName: "tbl_int_also",
        label: "Table Int Also",
        organism: "Homo sapiens",
        links: [],
        dataset: makeDataset("tbl_int_also", ["dev", "int"]),
      },
    ],
    links: [],
    description: null,
    linkOnlyDestinations: [],
    restricted: true,
  },
];

describe("PublicationsPage", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/publications") {
        return Promise.resolve({
          ok: true,
          json: async () => ({ publications: samplePubs }),
        });
      }
      if (url === "/api/assay-types") {
        return Promise.resolve({
          ok: true,
          json: async () => ({ assayTypes: { rna_seq: "Bulk RNA-seq" } }),
        });
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    }) as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("computes paper-level DestinationBadge across all pub.tables (not just tables[0]) and keeps interactive controls un-nested", async () => {
    render(<PublicationsPage />);

    await waitFor(() => {
      expect(screen.getByText(/Multi-table restricted paper/)).toBeInTheDocument();
    });

    // Paper combines ["dev"] and ["dev", "int"] -> highest cleared instance is "int" -> "Internal only"
    // whereas tables[0] alone was ["dev"] ("Dev only").
    const article = document.querySelector('article[id^="pub-"]')!;
    const header = article.querySelector("header")!;
    expect(header).toHaveTextContent("Internal only");
    expect(document.querySelector(".pubs-facets")).not.toBeNull();

    // CollapsibleDatasetCard expand button must NOT contain InfoTooltip or DatasetTagChips toggle button
    const expandBtn = screen.getByRole("button", { name: /Table Dev Only/ });
    expect(expandBtn).toHaveAttribute("aria-expanded", "false");
    expect(expandBtn.querySelector("button")).toBeNull();

    // Author search highlights match with <mark>
    const authorInput = screen.getByLabelText("Author");
    fireEvent.change(authorInput, { target: { value: "Alice" } });
    const mark = article.querySelector("mark");
    expect(mark).not.toBeNull();
    expect(mark).toHaveTextContent("Alice");
  });

  it("re-collapses manually expanded AuthorList after searching 'hidden' and clearing query back to '' (no A->B->A resurrection)", async () => {
    render(<PublicationsPage />);

    await waitFor(() => {
      expect(screen.getByText(/Multi-table restricted paper/)).toBeInTheDocument();
    });

    // Initially collapsed: "Hidden Middle" is hidden behind "(1 more)"
    expect(screen.queryByText(/Hidden Middle/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "(1 more)" }));
    expect(screen.getByText(/Hidden Middle/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "show fewer" })).toBeInTheDocument();

    // Search "hidden" -> auto-expands & highlights
    const authorInput = screen.getByLabelText("Author");
    fireEvent.change(authorInput, { target: { value: "hidden" } });
    expect(document.querySelector("mark")).toHaveTextContent("Hidden Middle");

    // Clear query back to "" -> must re-collapse instead of resurrecting prior manual expansion
    fireEvent.change(authorInput, { target: { value: "" } });
    expect(screen.queryByText(/Hidden Middle/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "(1 more)" })).toBeInTheDocument();
  });
});
