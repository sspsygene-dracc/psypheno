import "@/styles/globals.css";
import type { AppProps } from "next/app";
import { useRouter } from "next/router";
import ErrorBoundary from "@/components/ErrorBoundary";

export default function App({ Component, pageProps }: AppProps) {
  const router = useRouter();
  return (
    <ErrorBoundary resetKey={router.asPath}>
      <Component {...pageProps} />
    </ErrorBoundary>
  );
}
