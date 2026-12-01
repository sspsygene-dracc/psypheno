import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import DatasetTagChips from "@/components/DatasetTagChips";

const regions = [
  { id: "UBERON:0001870", label: "Frontal cortex" },
  { id: "UBERON:0001871", label: "Temporal lobe" },
  { id: "UBERON:0001872", label: "Parietal lobe" },
  { id: "UBERON:0002021", label: "Occipital lobe" },
  { id: "UBERON:0001876", label: "Amygdala" },
  { id: "UBERON:0001954", label: "Hippocampus" },
];

describe("DatasetTagChips", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders nothing when no tags are present", () => {
    const { container } = render(<DatasetTagChips tags={{}} />);
    expect(container.firstChild).toBeNull();
  });

  it("renders expandable +N more button that toggles overflow regions without bubbling clicks", () => {
    const parentClick = vi.fn();
    const parentMouseDown = vi.fn();
    render(
      <div onClick={parentClick} onMouseDown={parentMouseDown}>
        <DatasetTagChips
          tags={{
            model_system: "postmortem_brain",
            experiment_type: "rnaseq",
            anatomy: regions,
            stage: "adult",
          }}
          maxRegions={4}
        />
      </div>,
    );

    expect(screen.getByText("Frontal cortex")).toBeInTheDocument();
    expect(screen.queryByText("Amygdala")).not.toBeInTheDocument();

    const toggle = screen.getByRole("button", { name: "+2 more" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    fireEvent.mouseDown(toggle);
    fireEvent.click(toggle);
    expect(parentMouseDown).not.toHaveBeenCalled();
    expect(parentClick).not.toHaveBeenCalled();
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveTextContent("Show less");
    expect(screen.getByText("Amygdala")).toBeInTheDocument();
    expect(screen.getByText("Hippocampus")).toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Amygdala")).not.toBeInTheDocument();
  });

  it("renders a non-interactive span instead of a button when expandable=false", () => {
    render(
      <DatasetTagChips
        tags={{ anatomy: regions }}
        maxRegions={4}
        expandable={false}
      />,
    );

    expect(screen.getByText("+2 more")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});
