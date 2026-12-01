import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, waitFor, cleanup } from "@testing-library/react";
import DownloadPage from "@/pages/download";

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

function makeDataset(overrides: Record<string, unknown>) {
  return {
    table_name: "ds_a",
    short_label: "ds_a",
    medium_label: "Dataset A",
    long_label: "Dataset A Long",
    description: "Description",
    gene_columns: "gene",
    gene_species: "human",
    display_columns: "gene",
    scalar_columns: "",
    link_tables: null,
    links: [],
    categories: null,
    source: null,
    assay: "rna_seq",
    organism: "Homo sapiens",
    publication_first_author: null,
    publication_last_author: null,
    publication_author_count: null,
    publication_year: 2026,
    publication_journal: null,
    publication_doi: null,
    destinations: ["dev", "int", "prod"],
    ...overrides,
  };
}

describe("DownloadPage", () => {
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

    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/full-datasets") {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            datasets: [
              makeDataset({
                table_name: "internal_ds",
                short_label: "internal_ds",
                medium_label: "Internal Dataset",
                assay: "rna_seq",
                destinations: ["dev", "int"],
              }),
              makeDataset({
                table_name: "public_ds",
                short_label: "public_ds",
                medium_label: "Public Dataset",
                assay: "behavior",
                destinations: ["dev", "int", "prod"],
              }),
            ],
          }),
        });
      }
      if (url === "/api/assay-types") {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            assayTypes: { rna_seq: "Bulk RNA-seq", behavior: "Behavior" },
          }),
        });
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    }) as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    window.matchMedia = originalMatchMedia;
    globalThis.IntersectionObserver = originalIntersectionObserver;
  });

  it("reads assayTypes labels and renders destination badges in rows and TOC", async () => {
    render(<DownloadPage />);

    await waitFor(() => {
      expect(screen.getAllByText("Internal Dataset").length).toBeGreaterThan(0);
    });

    // Assay type human-readable label renders (from types.assayTypes, not raw "rna_seq")
    expect(screen.getAllByText("Bulk RNA-seq").length).toBeGreaterThan(0);
    expect(screen.queryByText("rna_seq")).not.toBeInTheDocument();

    // Non-prod dataset gets "Internal only" in the row and compact "int" in the TOC
    expect(screen.getByText("Internal only")).toBeInTheDocument();
    expect(screen.getByText("int")).toBeInTheDocument();

    // Prod dataset gets no dev/int badge
    expect(screen.queryByText("Dev only")).not.toBeInTheDocument();
  });
});
