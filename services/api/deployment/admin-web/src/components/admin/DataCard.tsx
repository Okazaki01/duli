import type { PointerEvent, ReactNode } from "react";
import { useAdminPrefs } from "../../hooks/useAdminPrefs";

const MAX_DEG = 5;

interface DataCardProps {
  children: ReactNode;
  /** data-ocid, e.g. overview.metric.card.1 */
  ocid: string;
  className?: string;
  /** pointer tilt feedback; auto-disabled when flat, reduced motion, or touch */
  tilt?: boolean;
  /** KPI plate (stronger metal shadow) vs. regular panel */
  variant?: "kpi" | "panel";
  maxDeg?: number;
}

/**
 * Metal-bevel data panel. Tilts toward the pointer with a warm light spot (same behaviour as
 * TiltCard) but reads the dashboard 3D / motion preferences, so it stays still when flat.
 */
export function DataCard({
  children,
  ocid,
  className = "",
  tilt = true,
  variant = "panel",
  maxDeg = MAX_DEG,
}: DataCardProps) {
  const { canTilt, flat } = useAdminPrefs();
  const tiltOn = tilt && canTilt;

  const onMove = (e: PointerEvent<HTMLElement>) => {
    if (!tiltOn || e.pointerType !== "mouse") return;
    const el = e.currentTarget;
    const r = el.getBoundingClientRect();
    const px = (e.clientX - r.left) / r.width;
    const py = (e.clientY - r.top) / r.height;
    el.style.setProperty(
      "--tilt-x",
      `${(-(py - 0.5) * 2 * maxDeg).toFixed(2)}deg`,
    );
    el.style.setProperty(
      "--tilt-y",
      `${((px - 0.5) * 2 * maxDeg).toFixed(2)}deg`,
    );
    el.style.setProperty("--light-x", `${(px * 100).toFixed(1)}%`);
    el.style.setProperty("--light-y", `${(py * 100).toFixed(1)}%`);
  };

  const onLeave = (e: PointerEvent<HTMLElement>) => {
    const s = e.currentTarget.style;
    s.setProperty("--tilt-x", "0deg");
    s.setProperty("--tilt-y", "0deg");
    s.removeProperty("--light-x");
    s.removeProperty("--light-y");
  };

  const shadow = flat
    ? "shadow-subtle"
    : variant === "kpi"
      ? "shadow-kpi hover:shadow-depth-2"
      : "shadow-depth-1 hover:shadow-depth-2";

  return (
    <div className="perspective-near h-full">
      <article
        data-ocid={ocid}
        onPointerMove={onMove}
        onPointerLeave={onLeave}
        className={`data-card tilt-card group h-full min-w-0 ${shadow} ${className}`}
      >
        {children}
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 overflow-hidden rounded-[inherit]"
        >
          {tiltOn && (
            <span className="light-spot opacity-0 transition-opacity duration-300 group-hover:opacity-100" />
          )}
          {!flat && (
            <>
              <span className="edge-metal-strong absolute inset-0 rounded-[inherit]" />
              <span className="absolute inset-x-[8%] top-0 h-px bg-gradient-to-r from-transparent via-primary/40 to-transparent opacity-60 transition-opacity duration-300 group-hover:opacity-100" />
            </>
          )}
        </span>
      </article>
    </div>
  );
}
