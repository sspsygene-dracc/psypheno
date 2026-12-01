import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import type { NextPageContext } from "next";
import NotFoundPage from "@/pages/404";
import ErrorPage from "@/pages/_error";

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
  default: () => <header data-testid="header">Header</header>,
}));

vi.mock("@/components/Footer", () => ({
  default: () => <footer data-testid="footer">Footer</footer>,
}));

describe("404 and _error pages", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders branded 404 page with Header, Footer, and navigation links", () => {
    render(<NotFoundPage />);
    expect(screen.getByTestId("header")).toBeInTheDocument();
    expect(screen.getByTestId("footer")).toBeInTheDocument();
    expect(screen.getByText("404")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Page not found" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go to home page" })).toHaveAttribute("href", "/");
    expect(screen.getByRole("link", { name: "Browse full datasets" })).toHaveAttribute(
      "href",
      "/full-datasets",
    );
    expect(screen.getByRole("link", { name: "Publications" })).toHaveAttribute(
      "href",
      "/publications",
    );
  });

  it("renders _error page safely for server 500, 404, and client error states", () => {
    const { rerender } = render(<ErrorPage statusCode={500} />);
    expect(screen.getByTestId("header")).toBeInTheDocument();
    expect(screen.getByTestId("footer")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Error 500");
    expect(screen.getByRole("alert")).toHaveTextContent("HTTP 500");

    rerender(<ErrorPage statusCode={404} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Page not found");

    rerender(<ErrorPage />);
    expect(screen.getByRole("alert")).toHaveTextContent("Application error");
  });

  it("derives statusCode cleanly in ErrorPage.getInitialProps", () => {
    expect(
      ErrorPage.getInitialProps({ res: { statusCode: 502 } } as unknown as NextPageContext),
    ).toEqual({ statusCode: 502 });
    expect(
      ErrorPage.getInitialProps({ err: { statusCode: 503 } } as unknown as NextPageContext),
    ).toEqual({ statusCode: 503 });
    expect(
      ErrorPage.getInitialProps({ err: {} } as unknown as NextPageContext),
    ).toEqual({ statusCode: 500 });
    expect(
      ErrorPage.getInitialProps({} as unknown as NextPageContext),
    ).toEqual({ statusCode: 404 });
  });
});
