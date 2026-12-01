import type { CSSProperties, ReactNode } from "react";
import Head from "next/head";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import { TEXT } from "@/lib/palette";

export type PageLayoutProps = {
  title: string;
  description?: string;
  maxWidth?: number | string;
  mainStyle?: CSSProperties;
  className?: string;
  headChildren?: ReactNode;
  children: ReactNode;
};

export default function PageLayout({
  title,
  description,
  maxWidth = 1200,
  mainStyle,
  className,
  headChildren,
  children,
}: PageLayoutProps) {
  return (
    <>
      <Head>
        <title>{title}</title>
        {description ? <meta name="description" content={description} /> : null}
        {headChildren}
      </Head>
      <div
        style={{
          minHeight: "100vh",
          background: "#ffffff",
          display: "flex",
          flexDirection: "column",
        }}
      >
        <Header />
        <main
          className={className}
          style={{
            flex: 1,
            width: "100%",
            maxWidth,
            boxSizing: "border-box",
            margin: "0 auto",
            padding: "24px 16px",
            color: TEXT.body,
            ...mainStyle,
          }}
        >
          {children}
        </main>
        <Footer />
      </div>
    </>
  );
}
