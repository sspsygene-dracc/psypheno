import Head from "next/head";
import Link from "next/link";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import { LINK, PRIMARY_BUTTON, TEXT } from "@/lib/palette";

export default function NotFoundPage() {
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
        <title>Page not found — SSPsyGene</title>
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
          style={{
            border: "1px solid #e5e7eb",
            borderRadius: 12,
            padding: 32,
            background: "#f9fafb",
          }}
        >
          <p
            style={{
              margin: "0 0 8px",
              fontSize: 13,
              fontWeight: 700,
              letterSpacing: "0.06em",
              textTransform: "uppercase",
              color: TEXT.muted,
            }}
          >
            404
          </p>
          <h1
            style={{
              margin: "0 0 12px",
              fontSize: 28,
              fontWeight: 700,
              color: TEXT.body,
            }}
          >
            Page not found
          </h1>
          <p
            style={{
              margin: "0 0 24px",
              fontSize: 15,
              lineHeight: 1.6,
              color: TEXT.secondary,
            }}
          >
            The page you requested could not be found. It may have moved, or
            the link may be out of date.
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
                padding: "9px 18px",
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
                color: LINK.color,
                fontSize: 14,
                fontWeight: 600,
                textDecoration: "none",
              }}
            >
              Browse full datasets
            </Link>
            <Link
              href="/publications"
              style={{
                color: LINK.color,
                fontSize: 14,
                fontWeight: 600,
                textDecoration: "none",
              }}
            >
              Publications
            </Link>
          </div>
        </div>
      </main>
      <Footer />
    </div>
  );
}
