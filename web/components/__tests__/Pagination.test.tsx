import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import Pagination from "@/components/Pagination";

afterEach(() => {
  cleanup();
});

describe("Pagination", () => {
  it("renders accessible nav, aria-current on active page, and Prev/Next disabled states", () => {
    const onPageChange = vi.fn();
    render(
      <Pagination
        page={1}
        totalPages={5}
        total={50}
        onPageChange={onPageChange}
      />,
    );

    const nav = screen.getByRole("navigation", { name: "Pagination" });
    expect(nav).toBeInTheDocument();
    expect(screen.getByText("Page 1 of 5 (50 total)")).toBeInTheDocument();

    const prevBtn = screen.getByRole("button", { name: "Prev" });
    const nextBtn = screen.getByRole("button", { name: "Next" });
    expect(prevBtn).toBeDisabled();
    expect(nextBtn).toBeEnabled();

    const page1 = screen.getByRole("button", { name: "1" });
    const page2 = screen.getByRole("button", { name: "2" });
    expect(page1).toHaveAttribute("aria-current", "page");
    expect(page2).not.toHaveAttribute("aria-current");

    fireEvent.click(page1);
    expect(onPageChange).not.toHaveBeenCalled();

    fireEvent.click(nextBtn);
    expect(onPageChange).toHaveBeenCalledWith(2);

    fireEvent.click(page2);
    expect(onPageChange).toHaveBeenCalledWith(2);
  });

  it("preserves the E2E DOM contract: page buttons div immediately precedes Next button", () => {
    const onPageChange = vi.fn();
    render(
      <Pagination
        page={3}
        totalPages={12}
        total={120}
        onPageChange={onPageChange}
      />,
    );

    const nextBtn = screen.getByRole("button", { name: "Next" });
    const prevSibling = nextBtn.previousElementSibling;
    expect(prevSibling).not.toBeNull();
    expect(prevSibling?.tagName).toBe("DIV");

    const buttonsInsideDiv = prevSibling?.querySelectorAll("button") ?? [];
    expect(buttonsInsideDiv.length).toBeGreaterThan(0);
    const lastPageBtn = buttonsInsideDiv[buttonsInsideDiv.length - 1];
    expect(lastPageBtn).toHaveTextContent("12");

    fireEvent.click(lastPageBtn);
    expect(onPageChange).toHaveBeenCalledWith(12);
  });

  it("disables Next on the last page and navigates backward via Prev", () => {
    const onPageChange = vi.fn();
    render(
      <Pagination
        page={5}
        totalPages={5}
        onPageChange={onPageChange}
      />,
    );

    const prevBtn = screen.getByRole("button", { name: "Prev" });
    const nextBtn = screen.getByRole("button", { name: "Next" });
    expect(prevBtn).toBeEnabled();
    expect(nextBtn).toBeDisabled();

    fireEvent.click(prevBtn);
    expect(onPageChange).toHaveBeenCalledWith(4);
  });

  it("renders ellipses for distant page ranges and disables controls when loading", () => {
    const onPageChange = vi.fn();
    const { rerender } = render(
      <Pagination
        page={10}
        totalPages={20}
        onPageChange={onPageChange}
      />,
    );

    expect(screen.getByRole("button", { name: "1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "2" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "8" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "10" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByRole("button", { name: "12" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "20" })).toBeInTheDocument();

    rerender(
      <Pagination
        page={10}
        totalPages={20}
        loading
        onPageChange={onPageChange}
      />,
    );
    expect(screen.getByRole("button", { name: "Prev" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "8" })).toBeDisabled();
  });

  it("supports custom summary, optional pageSize selector, and single-page modes", () => {
    const onPageChange = vi.fn();
    const onPageSizeChange = vi.fn();

    const { rerender } = render(
      <Pagination
        page={1}
        totalPages={1}
        onPageChange={onPageChange}
      />,
    );
    expect(screen.queryByRole("navigation")).toBeNull();

    rerender(
      <Pagination
        page={1}
        totalPages={1}
        summary="Showing all 7 rows"
        variant="bar"
        onPageChange={onPageChange}
      />,
    );
    expect(screen.getByRole("navigation")).toBeInTheDocument();
    expect(screen.getByText("Showing all 7 rows")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull();

    rerender(
      <Pagination
        page={2}
        totalPages={4}
        pageSize={50}
        onPageSizeChange={onPageSizeChange}
        summary="Showing page 2 of 4 · 180 total genes"
        onPageChange={onPageChange}
      />,
    );
    expect(
      screen.getByText("Showing page 2 of 4 · 180 total genes"),
    ).toBeInTheDocument();
    const select = screen.getByLabelText("Rows per page") as HTMLSelectElement;
    expect(select.value).toBe("50");
    fireEvent.change(select, { target: { value: "100" } });
    expect(onPageSizeChange).toHaveBeenCalledWith(100);
  });
});
