import type { NextPageContext } from "next";
import Head from "next/head";
import Link from "next/link";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import { BOX, ERROR_TEXT, LINK, PRIMARY_BUTTON } from "@/lib/palette";

interface ErrorPageProps {
  statusCode?: number;
}

function ErrorPage({ statusCode }: ErrorPageProps) {
  const title =
    statusCode === 404
      ? "Page not found"
      : statusCode
        ? `Error ${statusCode}`
        : "Application error";
  const message =
    statusCode === 404
      ? "The page you requested could not be found."
      : statusCode
        ? `An unexpected server error occurred (HTTP ${statusCode}).`
        : "An unexpected client error occurred while loading this page.";

  return (
    <div
      style={{
        minHeight: "100vh",
        display: "flex",
        flexDirection: "column",
        background: "#ffffff",
      }}
    >
      <Head>
        <title>{`${title} — SSPsyGene`}</title>
      </Head>
      <Header />
      <main
        style={{
          flex: 1,
          maxWidth: 720,
          width: "100%",
          margin: "0 auto",
          padding: "56px 16px",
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
              fontSize: 24,
              fontWeight: 700,
              color: ERROR_TEXT,
            }}
          >
            {title}
          </h1>
          <p style={{ margin: "0 0 20px", fontSize: 15, lineHeight: 1.6 }}>
            {message}
          </p>
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 16,
            }}
          >
            <Link
              href="/"
              style={{
                display: "inline-block",
                padding: "8px 16px",
                borderRadius: 8,
                background: PRIMARY_BUTTON.background,
                border: `1px solid ${PRIMARY_BUTTON.border}`,
                color: PRIMARY_BUTTON.color,
                fontSize: 14,
                fontWeight: 600,
                textDecoration: "none",
              }}
            >
              Go to home page
            </Link>
            <Link
              href="/full-datasets"
              style={{
                color: LINK.hover,
                fontSize: 14,
                fontWeight: 600,
                textDecoration: "underline",
              }}
            >
              Browse full datasets
            </Link>
          </div>
        </div>
      </main>
      <Footer />
    </div>
  );
}

ErrorPage.getInitialProps = ({ res, err }: NextPageContext): ErrorPageProps => {
  const statusCode = res ? res.statusCode : err ? (err.statusCode ?? 500) : 404;
  return { statusCode };
};

export default ErrorPage;
