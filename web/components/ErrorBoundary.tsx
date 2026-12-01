import { Component, type ErrorInfo, type ReactNode } from "react";
import Link from "next/link";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import { BOX, ERROR_TEXT, LINK, PRIMARY_BUTTON } from "@/lib/palette";

interface ErrorBoundaryProps {
  children: ReactNode;
  resetKey?: string;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

export default class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("Uncaught render error:", error, info.componentStack);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false });
    }
  }

  private handleReset = (): void => {
    this.setState({ hasError: false });
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div
        style={{
          minHeight: "100vh",
          display: "flex",
          flexDirection: "column",
          background: "#ffffff",
        }}
      >
        <Header />
        <main
          style={{
            flex: 1,
            maxWidth: 720,
            width: "100%",
            margin: "0 auto",
            padding: "48px 16px",
          }}
        >
          <div
            role="alert"
            style={{
              background: BOX.error.background,
              border: BOX.error.border,
              color: BOX.error.color,
              borderRadius: 12,
              padding: 24,
            }}
          >
            <h1
              style={{
                margin: "0 0 8px",
                fontSize: 22,
                fontWeight: 700,
                color: ERROR_TEXT,
              }}
            >
              Something went wrong
            </h1>
            <p style={{ margin: "0 0 20px", fontSize: 15, lineHeight: 1.5 }}>
              An unexpected error occurred while displaying this page. You can
              try again or return to the home page.
            </p>
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                gap: 16,
              }}
            >
              <button
                type="button"
                onClick={this.handleReset}
                style={{
                  background: PRIMARY_BUTTON.background,
                  color: PRIMARY_BUTTON.color,
                  border: `1px solid ${PRIMARY_BUTTON.border}`,
                  borderRadius: 8,
                  padding: "8px 16px",
                  fontSize: 14,
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Try again
              </button>
              <Link
                href="/"
                style={{
                  color: LINK.hover,
                  fontSize: 14,
                  fontWeight: 600,
                  textDecoration: "underline",
                }}
              >
                Go to home page
              </Link>
            </div>
          </div>
        </main>
        <Footer />
      </div>
    );
  }
}
