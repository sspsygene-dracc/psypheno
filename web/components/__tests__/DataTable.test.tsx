import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import DataTable from "@/components/DataTable";

const mockPush = vi.fn();
vi.mock("next/router", () => ({
  useRouter: () => ({
    pathname: "/",
    query: {},
    push: mockPush,
    replace: vi.fn(),
  }),
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    onClick,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
    onClick?: React.MouseEventHandler<HTMLAnchorElement>;
    [key: string]: unknown;
  }) => (
    <a href={href} onClick={onClick} {...rest}>
      {children}
    </a>
  ),
}));

describe("DataTable", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    mockPush.mockReset();
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("renders sortable headers with scope=col, aria-sort, and sibling InfoTooltip (no nested buttons)", () => {
    render(
      <DataTable
        columns={["gene", "log2fc", "pvalue"]}
        scalarColumns={["log2fc", "pvalue"]}
        geneColumns={["gene"]}
        pvalueColumn="pvalue"
        fieldLabels={{ pvalue: "Nominal p-value" }}
        rows={[
          { gene: "TP53", log2fc: -1.5, pvalue: 0.001 },
          { gene: "BRCA1", log2fc: 2.0, pvalue: 0.25 },
        ]}
      />,
    );

    const headers = screen.getAllByRole("columnheader");
    expect(headers).toHaveLength(3);
    for (const th of headers) {
      expect(th).toHaveAttribute("scope", "col");
      expect(th).toHaveAttribute("aria-sort", "none");
    }

    const pvalSortBtn = screen.getByRole("button", { name: "Pvalue" });
    const tipBtn = screen.getByRole("button", { name: "Column info: Pvalue" });
    expect(pvalSortBtn.contains(tipBtn)).toBe(false);

    // Cycle sort: none -> asc -> desc -> asc_abs -> desc_abs -> none (scalar column)
    fireEvent.click(pvalSortBtn);
    expect(pvalSortBtn.closest("th")).toHaveAttribute("aria-sort", "ascending");

    fireEvent.click(pvalSortBtn);
    expect(pvalSortBtn.closest("th")).toHaveAttribute("aria-sort", "descending");

    fireEvent.click(pvalSortBtn);
    expect(pvalSortBtn.closest("th")).toHaveAttribute("aria-sort", "ascending");

    fireEvent.click(pvalSortBtn);
    expect(pvalSortBtn.closest("th")).toHaveAttribute("aria-sort", "descending");

    fireEvent.click(pvalSortBtn);
    expect(pvalSortBtn.closest("th")).toHaveAttribute("aria-sort", "none");
  });

  it("aborts superseded gene-pair check on rapid clicks so only the latest navigation runs", async () => {
    const signals: AbortSignal[] = [];
    let callCount = 0;
    let resolveFirst!: (val: unknown) => void;
    let resolveSecond!: (val: unknown) => void;

    globalThis.fetch = vi.fn().mockImplementation((_url, init?: RequestInit) => {
      callCount++;
      if (init?.signal) signals.push(init.signal);
      if (callCount === 1) {
        return new Promise((res) => {
          resolveFirst = res;
        });
      }
      return new Promise((res) => {
        resolveSecond = res;
      });
    }) as typeof fetch;

    render(
      <DataTable
        columns={["target_gene", "pvalue"]}
        geneColumns={["target_gene"]}
        pvalueColumn="pvalue"
        currentPerturbedSymbol="FOXG1"
        rows={[
          { target_gene: "GENE_A", pvalue: 0.01 },
          { target_gene: "GENE_B", pvalue: 0.02 },
        ]}
      />,
    );

    fireEvent.click(screen.getByRole("link", { name: "GENE_A" }));
    fireEvent.click(screen.getByRole("link", { name: "GENE_B" }));

    expect(signals).toHaveLength(2);
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);

    resolveFirst({ ok: true, json: async () => ({ exists: true }) });
    await new Promise((r) => setTimeout(r, 10));
    expect(mockPush).not.toHaveBeenCalled();

    resolveSecond({ ok: true, json: async () => ({ exists: true }) });
    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledTimes(1);
    });
    expect(mockPush).toHaveBeenCalledWith("/?perturbed=FOXG1&target=GENE_B");
  });
});
