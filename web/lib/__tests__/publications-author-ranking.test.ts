import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import PublicationsPage from "@/pages/publications";
import type { PublicationEntry } from "@/pages/api/publications";

vi.mock("next/head", () => ({
  default: ({ children }: { children: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children),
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
  }) => React.createElement("a", { href, ...rest }, children),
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
  default: () => React.createElement("header", { "data-testid": "header" }),
}));

vi.mock("@/components/Footer", () => ({
  default: () => React.createElement("footer", { "data-testid": "footer" }),
}));

function makePub(
  partial: Partial<PublicationEntry> &
    Pick<PublicationEntry, "doi" | "title" | "year" | "authors">,
): PublicationEntry {
  return {
    pmid: null,
    journal: "Nature",
    firstAuthor: partial.authors[0] ?? null,
    lastAuthor: partial.authors[partial.authors.length - 1] ?? null,
    authorCount: partial.authors.length,
    organisms: ["Homo sapiens"],
    assays: ["rna_seq"],
    sspsygeneGrants: [],
    modelSystems: [],
    anatomy: [],
    tables: [],
    links: [],
    description: null,
    linkOnlyDestinations: [],
    restricted: false,
    ...partial,
  };
}

const samplePubs: PublicationEntry[] = [
  makePub({
    doi: "10.1000/jacqueline-2026",
    title: "Jacqueline Substring Paper",
    year: 2026,
    authors: [
      "Aaron Gordon",
      "Author Two",
      "Author Three",
      "Jacqueline M Martín",
      "Daniel H Geschwind",
    ],
  }),
  makePub({
    doi: "10.1000/liang-2026",
    title: "Liang Prefix Paper",
    year: 2026,
    authors: ["Liang, L.", "Zhang, S.", "Duan, J."],
  }),
  makePub({
    doi: "10.1000/jiwen-2025",
    title: "Middle Exact Surname Paper",
    year: 2025,
    authors: [
      "Xinhe Zheng",
      "Author Two",
      "Author Three",
      "Jiwen Li",
      "Xin Jin",
    ],
  }),
  makePub({
    doi: "10.1000/li-first-2023",
    title: "First Author Li Paper",
    year: 2023,
    authors: ["Li, C.", "Fleck, J. S.", "Knoblich, J. A."],
  }),
];

describe("PublicationsPage author search ranking", () => {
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

  function renderedCardIds(): string[] {
    return Array.from(document.querySelectorAll('article[id^="pub-"]')).map(
      (el) => decodeURIComponent(el.id.slice("pub-".length)),
    );
  }

  it("re-ranks cards by author match tier when searching 'li' and restores default order when cleared", async () => {
    render(React.createElement(PublicationsPage));

    await waitFor(() => {
      expect(screen.getByText(/First Author Li Paper/)).toBeInTheDocument();
    });

    // Default API order (year DESC, first author ASC)
    expect(renderedCardIds()).toEqual([
      "10.1000/jacqueline-2026",
      "10.1000/liang-2026",
      "10.1000/jiwen-2025",
      "10.1000/li-first-2023",
    ]);
    expect(
      screen.getByText(/sorted by year \(newest first\), then by first author/),
    ).toBeInTheDocument();

    const authorInput = screen.getByLabelText("Author");
    fireEvent.change(authorInput, { target: { value: "li" } });

    expect(renderedCardIds()).toEqual([
      "10.1000/li-first-2023", // Tier 1: first author exact surname
      "10.1000/liang-2026", // Tier 2: first author surname prefix
      "10.1000/jiwen-2025", // Tier 4: middle author exact surname
      "10.1000/jacqueline-2026", // Tier 7: fallback substring
    ]);
    expect(
      screen.getByText(/sorted by author match, then by year \(newest first\)/),
    ).toBeInTheDocument();

    // Clearing restores original order and summary wording.
    fireEvent.change(authorInput, { target: { value: "" } });
    expect(renderedCardIds()).toEqual([
      "10.1000/jacqueline-2026",
      "10.1000/liang-2026",
      "10.1000/jiwen-2025",
      "10.1000/li-first-2023",
    ]);
    expect(
      screen.getByText(/sorted by year \(newest first\), then by first author/),
    ).toBeInTheDocument();
  });

  it("auto-expands and highlights a collapsed middle author for cross-format queries like 'Li, J'", async () => {
    render(React.createElement(PublicationsPage));

    await waitFor(() => {
      expect(screen.getByText(/Middle Exact Surname Paper/)).toBeInTheDocument();
    });

    // "Jiwen Li" sits at index 3 (hidden behind "(1 more)" when collapsed).
    expect(screen.queryByText(/Jiwen Li/)).not.toBeInTheDocument();

    const authorInput = screen.getByLabelText("Author");
    fireEvent.change(authorInput, { target: { value: "Li, J" } });

    expect(renderedCardIds()).toEqual(["10.1000/jiwen-2025"]);
    const mark = document.querySelector("mark");
    expect(mark).not.toBeNull();
    expect(mark).toHaveTextContent("Jiwen Li");

    // Clearing re-collapses the hidden middle author.
    fireEvent.change(authorInput, { target: { value: "" } });
    expect(screen.queryByText(/Jiwen Li/)).not.toBeInTheDocument();
  });
});
