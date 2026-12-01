import { describe, it, expect, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import InfoTooltip from "@/components/InfoTooltip";

describe("InfoTooltip", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders a native button trigger with accessible label and toggles tooltip on focus, click, Escape, and outside mousedown", () => {
    render(
      <div>
        <InfoTooltip text="FDR adjusted p-value" label="Column info: FDR" />
        <button type="button">Outside target</button>
      </div>,
    );

    const trigger = screen.getByRole("button", { name: "Column info: FDR" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).not.toHaveAttribute("aria-describedby");
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    // Keyboard focus reveals tooltip and wires aria-describedby
    fireEvent.focus(trigger);
    const tip = screen.getByRole("tooltip");
    expect(tip).toHaveTextContent("FDR adjusted p-value");
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(trigger).toHaveAttribute("aria-describedby", tip.id);

    // Escape dismisses tooltip
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    // Click pins tooltip; outside mousedown dismisses it
    fireEvent.blur(trigger);
    fireEvent.click(trigger);
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByRole("button", { name: "Outside target" }));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("shows tooltip on mouseEnter and hides on mouseLeave", () => {
    render(<InfoTooltip text="Hover help" />);
    const trigger = screen.getByRole("button", { name: "More information" });
    const wrapper = trigger.parentElement!;

    fireEvent.mouseEnter(wrapper);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Hover help");

    fireEvent.mouseLeave(wrapper);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });
});
