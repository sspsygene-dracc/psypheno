import { useState, useRef, useEffect, useLayoutEffect, useId } from "react";
import styles from "./InfoTooltip.module.css";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

export default function InfoTooltip({
  text,
  size = 15,
  label,
}: {
  text: string;
  size?: number;
  label?: string;
}) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const show = !dismissed && (pinned || hovered || focused);
  const tooltipId = useId();
  const [tipStyle, setTipStyle] = useState<{
    top: number;
    left: number;
    visibility: "hidden" | "visible";
  }>({ top: 0, left: 0, visibility: "hidden" });
  const wrapperRef = useRef<HTMLSpanElement>(null);
  const tooltipRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!show) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPinned(false);
        setDismissed(true);
      }
    };
    const handleMouseDown = (e: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) {
        setPinned(false);
        setDismissed(true);
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("mousedown", handleMouseDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("mousedown", handleMouseDown);
    };
  }, [show]);

  // Position tooltip in viewport coordinates so it escapes any ancestor
  // overflow:hidden / overflow:auto (e.g. scrollable tables).
  useIsomorphicLayoutEffect(() => {
    if (!show) {
      setTipStyle((s) =>
        s.visibility === "hidden" ? s : { ...s, visibility: "hidden" },
      );
      return;
    }
    if (!wrapperRef.current || !tooltipRef.current) return;
    const iconRect = wrapperRef.current.getBoundingClientRect();
    const tipRect = tooltipRef.current.getBoundingClientRect();
    const margin = 8;
    const gap = 6;
    const spaceBelow = window.innerHeight - iconRect.bottom;
    const showAbove = spaceBelow < tipRect.height + gap + margin;
    const top = showAbove
      ? Math.max(margin, iconRect.top - tipRect.height - gap)
      : iconRect.bottom + gap;
    const iconCenter = iconRect.left + iconRect.width / 2;
    let left = iconCenter - tipRect.width / 2;
    if (left < margin) left = margin;
    if (left + tipRect.width > window.innerWidth - margin) {
      left = window.innerWidth - margin - tipRect.width;
    }
    setTipStyle({ top, left, visibility: "visible" });
  }, [show, text]);

  return (
    <span
      ref={wrapperRef}
      className={styles.wrapper}
      onMouseEnter={() => {
        setDismissed(false);
        setHovered(true);
      }}
      onMouseLeave={() => {
        setHovered(false);
        setDismissed(false);
      }}
    >
      <button
        type="button"
        aria-label={label ?? "More information"}
        aria-describedby={show ? tooltipId : undefined}
        aria-expanded={show}
        onFocus={() => {
          setDismissed(false);
          setFocused(true);
        }}
        onBlur={() => {
          setFocused(false);
          setPinned(false);
          setDismissed(false);
        }}
        onClick={(e) => {
          e.stopPropagation();
          if (pinned) {
            setPinned(false);
            setDismissed(true);
          } else {
            setPinned(true);
            setDismissed(false);
          }
        }}
        className={styles.trigger}
        style={{
          width: size,
          height: size,
          fontSize: size * 0.65,
        }}
      >
        i
      </button>
      {show && (
        <span
          ref={tooltipRef}
          id={tooltipId}
          role="tooltip"
          className={styles.tooltip}
          style={{
            top: tipStyle.top,
            left: tipStyle.left,
            visibility: tipStyle.visibility,
          }}
        >
          {text}
        </span>
      )}
    </span>
  );
}
