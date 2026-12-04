import { useEffect, useMemo, useRef, useState } from "react";
import { LINK, REGION_RING, TAG } from "@/lib/palette";
import styles from "./regions.module.css";

export type LocatorCoronalSlice = {
  index: number;
  /** Normalized anterior (+1) to posterior (-1) position along the A-P axis. */
  apPosition: number;
  label: string;
};

export type LocatorSection =
  | {
      kind: "surface";
      label: string;
      /** Optional hovered 2D panel ("lateral" or "medial") to emphasize in 3D. */
      activeSurface?: "lateral" | "medial" | null;
    }
  | {
      kind: "coronal";
      /** All coronal cutting planes displayed simultaneously in 3D. */
      slices: readonly LocatorCoronalSlice[];
      /** Optional hovered coronal slice index (0-based) to emphasize in 3D. */
      activeSlice?: number | null;
      label: string;
    };

type Vec3 = [number, number, number];
type Tri = {
  v0: Vec3;
  v1: Vec3;
  v2: Vec3;
  part: "left_cortex" | "right_cortex" | "cerebellum" | "brainstem";
};

function normalize(v: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / len, v[1] / len, v[2] / len];
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function sub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

/**
 * Procedural smooth 3D anatomical human brain mesh (left + right cerebral
 * hemispheres with frontal/temporal/occipital proportions, bilateral
 * cerebellar hemispheres, and brainstem descending ventrally along x = 0).
 *
 * Coordinate convention:
 *   x: left (-1) -> right (+1)
 *   y: ventral (-1) -> dorsal (+1)
 *   z: posterior (-1) -> anterior (+1)
 */
function buildBrainMesh(): Tri[] {
  const tris: Tri[] = [];

  const addGrid = (
    nu: number,
    nv: number,
    fn: (u: number, v: number) => Vec3,
    part: Tri["part"],
  ) => {
    const grid: Vec3[][] = [];
    for (let i = 0; i <= nu; i++) {
      const row: Vec3[] = [];
      const u = i / nu;
      for (let j = 0; j <= nv; j++) {
        const v = j / nv;
        row.push(fn(u, v));
      }
      grid.push(row);
    }
    for (let i = 0; i < nu; i++) {
      for (let j = 0; j < nv; j++) {
        const a = grid[i][j];
        const b = grid[i + 1][j];
        const c = grid[i + 1][j + 1];
        const d = grid[i][j + 1];
        tris.push({ v0: a, v1: b, v2: c, part });
        tris.push({ v0: a, v1: c, v2: d, part });
      }
    }
  };

  // Cerebral hemispheres (left = -1, right = +1)
  for (const side of [-1, 1] as const) {
    addGrid(
      14,
      18,
      (u, v) => {
        const phi = u * Math.PI;
        const theta = v * Math.PI * 2;
        const sx = Math.sin(phi) * Math.cos(theta);
        const sy = Math.cos(phi);
        const sz = Math.sin(phi) * Math.sin(theta);

        let x = sx > 0 ? sx * 0.52 : sx * 0.14;
        let y = sy * 0.62 + 0.24;
        const z = sz * 0.96;

        const apFactor = 1 - 0.16 * Math.max(0, z) - 0.12 * Math.max(0, -z - 0.35);
        x *= apFactor;

        const tempMask =
          Math.exp(-Math.pow((z - 0.05) / 0.42, 2)) *
          Math.exp(-Math.pow((sy + 0.55) / 0.45, 2)) *
          Math.max(0, sx);
        x += 0.12 * tempMask;
        y -= 0.18 * tempMask;

        if (z < -0.15 && sy < -0.25) {
          y += 0.16 * Math.min(1, (-z - 0.15) * 1.4) * Math.min(1, (-sy - 0.25) * 1.8);
        }

        const gyri =
          0.015 * Math.sin(z * 11 + sy * 5) * Math.cos(sx * 7) * Math.max(0, sx);
        x += gyri;
        y += gyri * 0.5;

        const wx = side * (x + 0.16);
        return [wx, y, z];
      },
      side === -1 ? "left_cortex" : "right_cortex",
    );
  }

  // Bilateral cerebellar hemispheres tucked in posterior fossa
  for (const side of [-1, 1] as const) {
    addGrid(
      8,
      10,
      (u, v) => {
        const phi = u * Math.PI;
        const theta = v * Math.PI * 2;
        const sx = Math.sin(phi) * Math.cos(theta);
        const sy = Math.cos(phi);
        const sz = Math.sin(phi) * Math.sin(theta);
        const x = side * (0.24 + sx * 0.26);
        const y = -0.34 + sy * 0.22;
        const z = -0.52 + sz * 0.3;
        return [x, y, z];
      },
      "cerebellum",
    );
  }

  // Midline brainstem (midbrain -> pons bulge -> medulla; |x| <= 0.21)
  addGrid(
    10,
    12,
    (u, v) => {
      const t = u;
      const theta = v * Math.PI * 2;
      const ponsBulge = Math.exp(-Math.pow((t - 0.42) / 0.22, 2));
      const rx = 0.15 + 0.06 * ponsBulge - 0.05 * t;
      const rz = 0.14 + 0.08 * ponsBulge - 0.05 * t;
      const y = -0.02 - t * 0.78;
      const zCenter = -0.14 - t * 0.14 + 0.06 * ponsBulge;
      const x = Math.cos(theta) * rx;
      const z = zCenter + Math.sin(theta) * rz;
      return [x, y, z];
    },
    "brainstem",
  );

  return tris;
}

function rotatePoint(p: Vec3, yaw: number, pitch: number): Vec3 {
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  const x1 = p[0] * cy + p[2] * sy;
  const z1 = -p[0] * sy + p[2] * cy;
  const y1 = p[1];
  const y2 = y1 * cp - z1 * sp;
  const z2 = y1 * sp + z1 * cp;
  return [x1, y2, z2];
}

const VIEW_ANGLES = {
  /** Front-oblique 3/4 view showing both parallel sagittal planes side-by-side. */
  surface: { yaw: -0.36, pitch: 0.24 },
  /** Left-oblique view (A left, P right) spreading all 5 coronal planes 1 -> 5. */
  coronal: { yaw: -1.12, pitch: 0.24 },
} as const;

const ROTATE_DURATION_MS = 420;

/**
 * Interactive 3D human brain section locator.
 *   - Lateral & midsagittal mode: displays two parallel rectangular sagittal
 *     planes — a lateral plane (x = +0.58, clear of the midline brainstem) and
 *     a midsagittal plane (x = 0, through corpus callosum & brainstem).
 *   - Coronal sections mode: displays all 5 coronal cutting planes simultaneously
 *     along the anterior-posterior axis, highlighting whichever slice is hovered.
 */
export function Brain3DLocator({
  section,
  width = 215,
  height = 175,
}: {
  section: LocatorSection;
  width?: number;
  height?: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const mesh = useMemo(() => buildBrainMesh(), []);
  const [angles, setAngles] = useState<{ yaw: number; pitch: number }>(
    () => ({ ...VIEW_ANGLES[section.kind] }),
  );
  const anglesRef = useRef(angles);
  useEffect(() => {
    anglesRef.current = angles;
  }, [angles]);
  const animRef = useRef<number | null>(null);
  const dragRef = useRef<{ x: number; y: number; yaw: number; pitch: number } | null>(null);

  const animateTo = (target: { yaw: number; pitch: number }) => {
    if (animRef.current !== null) {
      cancelAnimationFrame(animRef.current);
      animRef.current = null;
    }
    if (typeof requestAnimationFrame !== "function") return;
    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const start = { ...anglesRef.current };
    // Take shortest angular path for yaw (normalize delta into [-pi, pi])
    let dYaw = ((target.yaw - start.yaw + Math.PI) % (2 * Math.PI)) - Math.PI;
    if (dYaw < -Math.PI) dYaw += 2 * Math.PI;
    const dPitch = target.pitch - start.pitch;
    const snap = reducedMotion || (Math.abs(dYaw) < 1e-3 && Math.abs(dPitch) < 1e-3);
    const t0 = performance.now();
    const step = (now: number) => {
      const p = snap ? 1 : Math.min(1, (now - t0) / ROTATE_DURATION_MS);
      const eased = 1 - Math.pow(1 - p, 3);
      const next = {
        yaw: start.yaw + dYaw * eased,
        pitch: start.pitch + dPitch * eased,
      };
      anglesRef.current = next;
      setAngles(next);
      if (p < 1) {
        animRef.current = requestAnimationFrame(step);
      } else {
        animRef.current = null;
      }
    };
    animRef.current = requestAnimationFrame(step);
  };

  // Auto-rotate to an optimal vantage point whenever the user switches views
  const prevKindRef = useRef<LocatorSection["kind"]>(section.kind);
  useEffect(() => {
    if (prevKindRef.current === section.kind) return;
    prevKindRef.current = section.kind;
    animateTo(VIEW_ANGLES[section.kind]);
  }, [section.kind]);

  useEffect(() => {
    return () => {
      if (animRef.current !== null) cancelAnimationFrame(animRef.current);
    };
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const cx = width * 0.5;
    const cy = height * 0.5;
    const scale = Math.min(width, height) * 0.37;
    const cameraZ = 4.2;

    const project = (p: Vec3): [number, number, number] => {
      const r = rotatePoint(p, angles.yaw, angles.pitch);
      const persp = cameraZ / (cameraZ - r[2]);
      return [cx + r[0] * scale * persp, cy - r[1] * scale * persp, r[2]];
    };

    const lightDir = normalize([0.4, 0.7, 0.8]);

    type RenderItem = {
      depth: number;
      draw: () => void;
    };
    const items: RenderItem[] = [];

    for (const tri of mesh) {
      const r0 = rotatePoint(tri.v0, angles.yaw, angles.pitch);
      const r1 = rotatePoint(tri.v1, angles.yaw, angles.pitch);
      const r2 = rotatePoint(tri.v2, angles.yaw, angles.pitch);
      const n = normalize(cross(sub(r1, r0), sub(r2, r0)));
      const facing = Math.abs(n[2]);
      const ndl = Math.max(
        0,
        Math.abs(n[0] * lightDir[0] + n[1] * lightDir[1] + n[2] * lightDir[2]),
      );
      const depth = (r0[2] + r1[2] + r2[2]) / 3;
      const p0 = project(tri.v0);
      const p1 = project(tri.v1);
      const p2 = project(tri.v2);

      const baseShade =
        tri.part === "brainstem"
          ? [135, 145, 160]
          : tri.part === "cerebellum"
            ? [150, 160, 175]
            : [185, 192, 202];

      const lit = 0.55 + 0.45 * ndl;
      const r = Math.min(248, Math.round(baseShade[0] * lit));
      const g = Math.min(248, Math.round(baseShade[1] * lit));
      const b = Math.min(252, Math.round(baseShade[2] * lit));
      const alpha = 0.24 + 0.30 * facing;

      items.push({
        depth,
        draw: () => {
          ctx.beginPath();
          ctx.moveTo(p0[0], p0[1]);
          ctx.lineTo(p1[0], p1[1]);
          ctx.lineTo(p2[0], p2[1]);
          ctx.closePath();
          ctx.fillStyle = `rgba(${r},${g},${b},${alpha.toFixed(2)})`;
          ctx.fill();
        },
      });
    }

    const pushPlane = (opts: {
      corners: Vec3[];
      fillStyle: string;
      strokeStyle: string;
      lineWidth: number;
      tag?: { pos: Vec3; text: string; color: string; alpha?: number };
    }) => {
      const rp = opts.corners.map((c) => rotatePoint(c, angles.yaw, angles.pitch));
      const planeDepth = rp.reduce((acc, c) => acc + c[2], 0) / 4;
      const pp = opts.corners.map((c) => project(c));
      items.push({
        depth: planeDepth,
        draw: () => {
          ctx.beginPath();
          ctx.moveTo(pp[0][0], pp[0][1]);
          ctx.lineTo(pp[1][0], pp[1][1]);
          ctx.lineTo(pp[2][0], pp[2][1]);
          ctx.lineTo(pp[3][0], pp[3][1]);
          ctx.closePath();
          ctx.fillStyle = opts.fillStyle;
          ctx.fill();
          ctx.lineWidth = opts.lineWidth;
          ctx.strokeStyle = opts.strokeStyle;
          ctx.stroke();
          if (opts.tag) {
            const [tx, ty] = project(opts.tag.pos);
            ctx.save();
            ctx.globalAlpha = opts.tag.alpha ?? 1;
            ctx.fillStyle = opts.tag.color;
            ctx.font = "700 9.5px system-ui, -apple-system, sans-serif";
            ctx.textAlign = "center";
            ctx.textBaseline = "bottom";
            ctx.fillText(opts.tag.text, tx, ty);
            ctx.restore();
          }
        },
      });
    };

    if (section.kind === "surface") {
      const active = section.activeSurface ?? null;
      // 1. Medial (midsagittal) rectangular plane at x = 0 (cuts corpus callosum + brainstem)
      pushPlane({
        corners: [
          [0, 0.94, 1.04],
          [0, 0.94, -1.04],
          [0, -0.84, -1.04],
          [0, -0.84, 1.04],
        ],
        fillStyle:
          active === "medial"
            ? "rgba(37, 99, 235, 0.24)"
            : active === "lateral"
              ? "rgba(37, 99, 235, 0.05)"
              : "rgba(37, 99, 235, 0.12)",
        strokeStyle: LINK.color,
        lineWidth: active === "medial" ? 2.4 : active === "lateral" ? 1.0 : 1.7,
        tag: {
          pos: [0, 0.96, 0.92],
          text: "Midsagittal",
          color: LINK.color,
          alpha: active === "lateral" ? 0.45 : 1,
        },
      });

      // 2. Properly lateral sagittal rectangular plane at x = +0.58 (near hemisphere, strictly lateral cerebral cortex, clear of brainstem & cerebellum)
      pushPlane({
        corners: [
          [0.58, 0.86, 0.96],
          [0.58, 0.86, -0.96],
          [0.58, -0.44, -0.96],
          [0.58, -0.44, 0.96],
        ],
        fillStyle:
          active === "lateral"
            ? "rgba(17, 94, 89, 0.24)"
            : active === "medial"
              ? "rgba(17, 94, 89, 0.05)"
              : "rgba(17, 94, 89, 0.13)",
        strokeStyle: TAG.experiment.color,
        lineWidth: active === "lateral" ? 2.4 : active === "medial" ? 1.0 : 1.7,
        tag: {
          pos: [0.58, -0.40, 0.72],
          text: "Lateral",
          color: TAG.experiment.color,
          alpha: active === "medial" ? 0.45 : 1,
        },
      });
    } else {
      // Multi-plane coronal locator: render all 5 Allen coronal planes simultaneously!
      const activeIdx = section.activeSlice ?? null;
      for (const sl of section.slices) {
        const isActive = activeIdx === sl.index;
        const isDimmed = activeIdx !== null && !isActive;
        pushPlane({
          corners: [
            [-0.08, 0.92, sl.apPosition],
            [0.92, 0.92, sl.apPosition],
            [0.92, -0.82, sl.apPosition],
            [-0.08, -0.82, sl.apPosition],
          ],
          fillStyle: isActive
            ? "rgba(225, 29, 72, 0.26)"
            : isDimmed
              ? "rgba(225, 29, 72, 0.05)"
              : "rgba(225, 29, 72, 0.11)",
          strokeStyle: REGION_RING.selected,
          lineWidth: isActive ? 2.4 : isDimmed ? 0.9 : 1.4,
          tag: {
            pos: [0.42, 0.92, sl.apPosition],
            text: String(sl.index + 1),
            color: REGION_RING.selected,
            alpha: isDimmed ? 0.4 : 1,
          },
        });
      }
    }

    items.sort((a, b) => a.depth - b.depth);
    for (const it of items) it.draw();

    // Orientation labels (Anterior / Posterior / Dorsal)
    ctx.font = "600 10px system-ui, -apple-system, sans-serif";
    ctx.fillStyle = "#4b5563";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const axes: Array<[Vec3, string]> = [
      [[0, 0.12, 1.16], "A"],
      [[0, 0.12, -1.16], "P"],
      [[0, 1.12, -0.55], "D"],
    ];
    for (const [pos, txt] of axes) {
      const [px, py] = project(pos);
      ctx.fillText(txt, px, py);
    }
  }, [mesh, angles, section, width, height]);

  const footerLabel =
    section.kind === "surface"
      ? section.activeSurface === "lateral"
        ? "Lateral plane"
        : section.activeSurface === "medial"
          ? "Midsagittal plane"
          : section.label
      : section.activeSlice !== null && section.activeSlice !== undefined
        ? (section.slices[section.activeSlice]?.label ?? section.label)
        : section.label;

  return (
    <div className={styles.locatorCard} data-3d-locator>
      <div className={styles.locatorHeader}>
        <span className={styles.locatorTitle}>3D section locator</span>
        <button
          type="button"
          className={styles.locatorResetBtn}
          onClick={() => animateTo(VIEW_ANGLES[section.kind])}
          title="Reset 3D orientation"
        >
          Reset
        </button>
      </div>
      <canvas
        ref={canvasRef}
        width={width}
        height={height}
        aria-label={`3D human brain showing ${footerLabel}`}
        className={styles.locatorCanvas}
        style={{ width, height }}
        onPointerDown={(e) => {
          if (animRef.current !== null) {
            cancelAnimationFrame(animRef.current);
            animRef.current = null;
          }
          (e.currentTarget as HTMLCanvasElement).setPointerCapture(e.pointerId);
          dragRef.current = {
            x: e.clientX,
            y: e.clientY,
            yaw: anglesRef.current.yaw,
            pitch: anglesRef.current.pitch,
          };
        }}
        onPointerMove={(e) => {
          const d = dragRef.current;
          if (!d) return;
          const dx = e.clientX - d.x;
          const dy = e.clientY - d.y;
          const next = {
            yaw: d.yaw + dx * 0.012,
            pitch: Math.max(-1.1, Math.min(1.1, d.pitch + dy * 0.012)),
          };
          anglesRef.current = next;
          setAngles(next);
        }}
        onPointerUp={() => {
          dragRef.current = null;
        }}
        onPointerCancel={() => {
          dragRef.current = null;
        }}
      />
      <div className={styles.locatorFooter}>
        <span className={styles.locatorSectionLabel} title={footerLabel}>
          {footerLabel}
        </span>
        <span className={styles.locatorDragHint}>Drag to rotate</span>
      </div>
    </div>
  );
}
