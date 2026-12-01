import Link from "next/link";
import { useRouter } from "next/router";
import { useState, useEffect, useRef } from "react";
import { FEEDBACK_MAILTO } from "@/lib/contact";
import { REGIONS_ENABLED } from "@/lib/features";
import { NAV_ACTIVE } from "@/lib/palette";
import styles from "./Header.module.css";

// Top-level desktop links: only the most-used pages get a slot of their own.
const PRIMARY_LINKS = [
  { href: "/", label: "Home" },
  { href: "/full-datasets", label: "Full datasets" },
  { href: "/publications", label: "Publications" },
  { href: "/matrix", label: "Overview matrix" },
  ...(REGIONS_ENABLED ? [{ href: "/regions", label: "Brain regions" }] : []),
];

// Everything else is reachable via the "Other" dropdown on desktop, and
// flat in the mobile menu.
const OTHER_LINKS = [
  { href: "/most-significant", label: "Most Significant Genes" },
  { href: "/all-genes", label: "All Genes" },
  { href: "/significant-rows", label: "Significant Rows" },
  { href: "/methods", label: "Meta-Analysis Methods" },
  { href: "/gene-parser", label: "Gene Parser" },
  { href: "/dataset-changelog", label: "Changelog" },
  { href: "/download", label: "Download" },
];

const MOBILE_LINKS = [...PRIMARY_LINKS, ...OTHER_LINKS];

export default function Header() {
  const router = useRouter();
  const [prevPath, setPrevPath] = useState(router.pathname);
  const [menuOpen, setMenuOpen] = useState(false);
  const [otherOpen, setOtherOpen] = useState(false);
  if (prevPath !== router.pathname) {
    setPrevPath(router.pathname);
    setMenuOpen(false);
    setOtherOpen(false);
  }
  const menuRef = useRef<HTMLDivElement>(null);
  const otherRef = useRef<HTMLDivElement>(null);
  const otherButtonRef = useRef<HTMLButtonElement>(null);
  const otherMenuRef = useRef<HTMLDivElement>(null);
  const mobileButtonRef = useRef<HTMLButtonElement>(null);
  const pendingMenuFocusRef = useRef<"first" | "last" | null>(null);

  // Close mobile menu when clicking outside or pressing Escape
  useEffect(() => {
    if (!menuOpen) return;
    function handleClick(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    }
    function handleKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setMenuOpen(false);
        mobileButtonRef.current?.focus();
      }
    }
    document.addEventListener("mousedown", handleClick);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handleClick);
      document.removeEventListener("keydown", handleKey);
    };
  }, [menuOpen]);

  // Close "Other" desktop dropdown on outside click or ESC
  useEffect(() => {
    if (!otherOpen) return;
    if (pendingMenuFocusRef.current && otherMenuRef.current) {
      const items = Array.from(
        otherMenuRef.current.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      );
      if (items.length > 0) {
        const target =
          pendingMenuFocusRef.current === "last"
            ? items[items.length - 1]
            : items[0];
        target.focus();
      }
      pendingMenuFocusRef.current = null;
    }
    function handleClick(e: MouseEvent) {
      if (otherRef.current && !otherRef.current.contains(e.target as Node)) {
        setOtherOpen(false);
      }
    }
    function handleKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setOtherOpen(false);
        otherButtonRef.current?.focus();
      }
    }
    document.addEventListener("mousedown", handleClick);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handleClick);
      document.removeEventListener("keydown", handleKey);
    };
  }, [otherOpen]);

  const activeNavStyle = (active: boolean): React.CSSProperties | undefined =>
    active
      ? {
          color: NAV_ACTIVE.color,
          borderBottom: `2px solid ${NAV_ACTIVE.bar}`,
        }
      : undefined;

  const activeMobileStyle = (path: string): React.CSSProperties | undefined =>
    router.pathname === path
      ? {
          color: NAV_ACTIVE.color,
          background: NAV_ACTIVE.background,
          borderLeft: `3px solid ${NAV_ACTIVE.bar}`,
        }
      : undefined;

  const activeOtherItemStyle = (
    path: string,
  ): React.CSSProperties | undefined =>
    router.pathname === path
      ? {
          color: NAV_ACTIVE.color,
          background: NAV_ACTIVE.background,
        }
      : undefined;

  const otherIsActive = OTHER_LINKS.some((l) => router.pathname === l.href);

  return (
    <header className={styles.header}>
      <div className={styles.inner}>
        <div className={styles.logoWrap}>
          <Link href="/" className={styles.logoLink}>
            {/* eslint-disable-next-line @next/next/no-img-element -- static local logo sized via CSS */}
            <img
              src="/1763-ssPsyGeneLogo_v2_A.png"
              alt="SSPsyGene Logo"
              className={styles.logoImg}
            />
          </Link>
        </div>

        {/* Desktop nav */}
        <nav className={styles.navDesktop} aria-label="Primary navigation">
          {PRIMARY_LINKS.map(({ href, label }) => (
            <Link
              key={href}
              href={href}
              className={styles.navLink}
              style={activeNavStyle(router.pathname === href)}
            >
              {label}
            </Link>
          ))}
          <div ref={otherRef} className={styles.otherWrap}>
            <button
              ref={otherButtonRef}
              type="button"
              onClick={() => setOtherOpen((v) => !v)}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown" || e.key === "Home") {
                  e.preventDefault();
                  if (!otherOpen) {
                    pendingMenuFocusRef.current = "first";
                    setOtherOpen(true);
                  } else {
                    otherMenuRef.current
                      ?.querySelector<HTMLElement>('[role="menuitem"]')
                      ?.focus();
                  }
                } else if (e.key === "ArrowUp" || e.key === "End") {
                  e.preventDefault();
                  if (!otherOpen) {
                    pendingMenuFocusRef.current = "last";
                    setOtherOpen(true);
                  } else {
                    const items =
                      otherMenuRef.current?.querySelectorAll<HTMLElement>(
                        '[role="menuitem"]',
                      );
                    if (items && items.length > 0) {
                      items[items.length - 1].focus();
                    }
                  }
                }
              }}
              aria-haspopup="true"
              aria-expanded={otherOpen}
              aria-controls={otherOpen ? "header-other-menu" : undefined}
              className={styles.otherBtn}
              style={activeNavStyle(otherIsActive)}
            >
              Other
              <span
                aria-hidden="true"
                className={`${styles.otherCaret} ${otherOpen ? styles.otherCaretOpen : ""}`}
              >
                ▾
              </span>
            </button>
            {otherOpen && (
              <div
                ref={otherMenuRef}
                id="header-other-menu"
                role="menu"
                onKeyDown={(e) => {
                  const items = Array.from(
                    e.currentTarget.querySelectorAll<HTMLElement>(
                      '[role="menuitem"]',
                    ),
                  );
                  if (items.length === 0) return;
                  const idx = items.indexOf(
                    document.activeElement as HTMLElement,
                  );
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    items[(idx + 1) % items.length].focus();
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    items[(idx - 1 + items.length) % items.length].focus();
                  } else if (e.key === "Home") {
                    e.preventDefault();
                    items[0].focus();
                  } else if (e.key === "End") {
                    e.preventDefault();
                    items[items.length - 1].focus();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    setOtherOpen(false);
                    otherButtonRef.current?.focus();
                  }
                }}
                className={styles.otherMenu}
              >
                {OTHER_LINKS.map(({ href, label }) => (
                  <Link
                    key={href}
                    href={href}
                    role="menuitem"
                    className={styles.otherItem}
                    style={activeOtherItemStyle(href)}
                    onClick={() => setOtherOpen(false)}
                  >
                    {label}
                  </Link>
                ))}
              </div>
            )}
          </div>
          <a href={FEEDBACK_MAILTO} className={styles.navLink}>
            Feedback
          </a>
        </nav>

        {/* Mobile hamburger button */}
        <div ref={menuRef} className={styles.mobileWrap}>
          <button
            ref={mobileButtonRef}
            type="button"
            className={styles.menuBtn}
            onClick={() => setMenuOpen((v) => !v)}
            aria-label="Toggle navigation menu"
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? "header-mobile-menu" : undefined}
          >
            <svg
              width="22"
              height="22"
              viewBox="0 0 24 24"
              fill="none"
              stroke="#374151"
              strokeWidth="2"
              strokeLinecap="round"
            >
              {menuOpen ? (
                <>
                  <line x1="6" y1="6" x2="18" y2="18" />
                  <line x1="6" y1="18" x2="18" y2="6" />
                </>
              ) : (
                <>
                  <line x1="3" y1="6" x2="21" y2="6" />
                  <line x1="3" y1="12" x2="21" y2="12" />
                  <line x1="3" y1="18" x2="21" y2="18" />
                </>
              )}
            </svg>
          </button>

          {/* Mobile dropdown menu */}
          {menuOpen && (
            <nav
              id="header-mobile-menu"
              aria-label="Mobile navigation"
              className={styles.mobileMenu}
            >
              {MOBILE_LINKS.map(({ href, label }) => (
                <Link
                  key={href}
                  href={href}
                  className={styles.mobileLink}
                  style={activeMobileStyle(href)}
                  onClick={() => setMenuOpen(false)}
                >
                  {label}
                </Link>
              ))}
              <a href={FEEDBACK_MAILTO} className={styles.mobileLink}>
                Feedback
              </a>
            </nav>
          )}
        </div>
      </div>
    </header>
  );
}
