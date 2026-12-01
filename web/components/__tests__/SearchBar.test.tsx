import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import SearchBar from "@/components/SearchBar";
import type { SearchSuggestion } from "@/state/SearchSuggestion";

function makeSug(id: number, symbol: string): SearchSuggestion {
  return {
    centralGeneId: id,
    searchQuery: symbol.toLowerCase(),
    displayLabel: symbol,
    humanSymbol: symbol,
    mouseSymbols: null,
    humanSynonyms: null,
    mouseSynonyms: null,
    datasetCount: 3,
    kind: "gene",
  };
}

describe("SearchBar", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("exposes combobox ARIA attributes, supports ArrowDown/ArrowUp/Enter/Escape, and calls onSelect", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        suggestions: [makeSug(1, "FOXG1"), makeSug(2, "FOXP2")],
      }),
    }) as typeof fetch;

    const onSelect = vi.fn();
    render(
      <SearchBar
        id="sb-a11y"
        ariaLabel="Target gene"
        placeholder="Target gene"
        onSelect={onSelect}
      />,
    );

    const input = screen.getByRole("combobox", { name: "Target gene" });
    expect(input).toHaveAttribute("aria-autocomplete", "list");
    expect(input).toHaveAttribute("aria-expanded", "false");
    expect(input).not.toHaveAttribute("aria-controls");
    expect(input).not.toHaveAttribute("aria-activedescendant");

    fireEvent.change(input, { target: { value: "FOX_uniq1" } });

    await waitFor(() => {
      expect(screen.getByRole("listbox", { name: "Gene suggestions" })).toBeInTheDocument();
    });

    expect(input).toHaveAttribute("aria-expanded", "true");
    expect(input).toHaveAttribute("aria-controls", "sb-a11y-listbox");

    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);
    expect(options[0]).toHaveAttribute("aria-selected", "false");

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input).toHaveAttribute("aria-activedescendant", "sb-a11y-option-0");
    expect(options[0]).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input).toHaveAttribute("aria-activedescendant", "sb-a11y-option-1");
    expect(options[1]).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(input).toHaveAttribute("aria-activedescendant", "sb-a11y-option-0");

    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ humanSymbol: "FOXG1" }));
    expect(input).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();

    // Re-typing opens again, Escape closes
    fireEvent.change(input, { target: { value: "FOX_uniq1" } });
    await waitFor(() => {
      expect(screen.getByRole("listbox")).toBeInTheDocument();
    });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input).toHaveAttribute("aria-expanded", "false");
  });

  it("clears stale suggestions when response is !res.ok and re-fetches when extraBody changes", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ suggestions: [makeSug(10, "TBR1")] }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({ error: "boom" }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ suggestions: [makeSug(11, "TCF4")] }),
      });
    globalThis.fetch = fetchMock as typeof fetch;

    const { rerender } = render(
      <SearchBar
        id="sb-err"
        ariaLabel="Perturbed gene"
        onSelect={vi.fn()}
        extraBody={{ direction: "perturbed" }}
      />,
    );

    const input = screen.getByRole("combobox", { name: "Perturbed gene" });
    fireEvent.change(input, { target: { value: "TBR_uniq2" } });
    await waitFor(() => {
      expect(screen.getByRole("listbox")).toBeInTheDocument();
    });

    // Failing response clears stale suggestions & closes listbox
    fireEvent.change(input, { target: { value: "TBR_uniq3" } });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    });

    // Changing extraBody triggers a fresh fetch with new query params
    rerender(
      <SearchBar
        id="sb-err"
        ariaLabel="Perturbed gene"
        onSelect={vi.fn()}
        extraBody={{ direction: "target" }}
      />,
    );
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
    expect(String(fetchMock.mock.calls[2][0])).toContain("direction=target");
  });

  it("clears typed draft when value prop transitions null -> selection -> null (no A->B->A resurrection)", () => {
    const selected = makeSug(42, "FOXG1");
    const { rerender } = render(
      <SearchBar id="sb-aba" ariaLabel="Gene" value={null} onSelect={vi.fn()} />,
    );

    const input = screen.getByRole("combobox", { name: "Gene" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "unsaved_draft" } });
    expect(input.value).toBe("unsaved_draft");

    rerender(
      <SearchBar id="sb-aba" ariaLabel="Gene" value={selected} onSelect={vi.fn()} />,
    );
    expect(input.value).toBe("FOXG1");

    rerender(
      <SearchBar id="sb-aba" ariaLabel="Gene" value={null} onSelect={vi.fn()} />,
    );
    expect(input.value).toBe("");
  });
});
