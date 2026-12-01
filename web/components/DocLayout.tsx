import type { ReactNode } from "react";
import PageLayout from "@/components/PageLayout";
import { LINK, TEXT } from "@/lib/palette";

export type DocTocItem = {
  id: string;
  label: string;
};

export type DocLayoutProps = {
  title: string;
  description?: string;
  heading: ReactNode;
  subtitle?: ReactNode;
  toc: readonly DocTocItem[];
  tocIdPrefix?: string;
  maxWidth?: number | string;
  children: ReactNode;
};

export default function DocLayout({
  title,
  description,
  heading,
  subtitle,
  toc,
  tocIdPrefix = "sec-",
  maxWidth = 800,
  children,
}: DocLayoutProps) {
  return (
    <PageLayout
      title={title}
      description={description}
      maxWidth={maxWidth}
      mainStyle={{ fontSize: 15, lineHeight: 1.7 }}
    >
      <h1 style={{ fontSize: 24, fontWeight: 700, marginBottom: 4 }}>
        {heading}
      </h1>
      {subtitle ? (
        <p style={{ color: TEXT.muted, fontSize: 14, marginBottom: 24 }}>
          {subtitle}
        </p>
      ) : null}

      {toc.length > 0 ? (
        <nav
          aria-label="Table of contents"
          style={{
            background: "#f9fafb",
            border: "1px solid #e5e7eb",
            borderRadius: 8,
            padding: "14px 20px",
            marginBottom: 32,
          }}
        >
          <div
            style={{
              fontWeight: 600,
              fontSize: 13,
              color: TEXT.muted,
              textTransform: "uppercase",
              marginBottom: 8,
            }}
          >
            Contents
          </div>
          <ol style={{ paddingLeft: 20, margin: 0, fontSize: 14 }}>
            {toc.map((item) => {
              const targetId =
                tocIdPrefix && !item.id.startsWith(tocIdPrefix)
                  ? `${tocIdPrefix}${item.id}`
                  : item.id;
              return (
                <li key={item.id} style={{ marginBottom: 2 }}>
                  <a
                    href={`#${targetId}`}
                    style={{ color: LINK.color, textDecoration: "none" }}
                    onClick={(e) => {
                      e.preventDefault();
                      document
                        .getElementById(targetId)
                        ?.scrollIntoView({ behavior: "smooth" });
                    }}
                  >
                    {item.label}
                  </a>
                </li>
              );
            })}
          </ol>
        </nav>
      ) : null}

      {children}
    </PageLayout>
  );
}
