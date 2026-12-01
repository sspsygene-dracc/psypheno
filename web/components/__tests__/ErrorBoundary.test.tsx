import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import ErrorBoundary from "@/components/ErrorBoundary";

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
  default: () => <header data-testid="header">Header</header>,
}));

vi.mock("@/components/Footer", () => ({
  default: () => <footer data-testid="footer">Footer</footer>,
}));

function Bomb({ shouldThrow }: { shouldThrow: boolean }) {
  if (shouldThrow) {
    throw new Error("boom render failure");
  }
  return <div>Healthy content</div>;
}

describe("ErrorBoundary", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders fallback UI with Header, Footer, and role=alert on render error, then recovers on Try again", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let shouldThrow = true;

    function ToggleBomb() {
      return <Bomb shouldThrow={shouldThrow} />;
    }

    render(
      <ErrorBoundary resetKey="/a">
        <ToggleBomb />
      </ErrorBoundary>,
    );

    expect(screen.getByTestId("header")).toBeInTheDocument();
    expect(screen.getByTestId("footer")).toBeInTheDocument();
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Something went wrong");
    expect(screen.getByRole("link", { name: "Go to home page" })).toHaveAttribute(
      "href",
      "/",
    );

    shouldThrow = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.getByText("Healthy content")).toBeInTheDocument();
    expect(errSpy).toHaveBeenCalled();
  });

  it("resets error state automatically when resetKey changes", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    const { rerender } = render(
      <ErrorBoundary resetKey="/broken">
        <Bomb shouldThrow={true} />
      </ErrorBoundary>,
    );
    expect(screen.getByRole("alert")).toBeInTheDocument();

    rerender(
      <ErrorBoundary resetKey="/healthy">
        <Bomb shouldThrow={false} />
      </ErrorBoundary>,
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("Healthy content")).toBeInTheDocument();
  });
});
