import type { ReactNode } from "react";
import { useAdminPrefs } from "../../hooks/useAdminPrefs";

/** Color strings for recharts / SVG (CSS vars resolve inside SVG presentation attributes). */
export const VIZ = {
  gold: "oklch(var(--chart-1))",
  copper: "oklch(var(--chart-2))",
  platinum: "oklch(var(--chart-3))",
  bronze: "oklch(var(--chart-4))",
  deepBronze: "oklch(var(--chart-5))",
  faceHi: "oklch(var(--viz-face-hi))",
  faceLo: "oklch(var(--viz-face-lo))",
  side: "oklch(var(--viz-side))",
  top: "oklch(var(--viz-top))",
  floor: "oklch(var(--viz-floor))",
  well: "oklch(var(--viz-well))",
  grid: "oklch(var(--border))",
  axis: "oklch(var(--muted-foreground))",
} as const;

/** Shared axis tick style for recharts (mono, muted). */
export const AXIS_TICK = {
  fill: VIZ.axis,
  fontSize: 11,
  fontFamily: "var(--font-mono)",
} as const;

interface ChartStageProps {
  children: ReactNode;
  /** data-ocid, e.g. overview.trend.chart_point */
  ocid?: string;
  /** Tailwind height class for the plot area, default h-64 */
  heightClass?: string;
  className?: string;
  /** accessible summary of what the chart shows */
  label: string;
}

/**
 * Chart plot area over a receding perspective floor grid. The floor hides automatically when
 * 3D is off or WebGL is unavailable (data-depth=flat CSS), so charts stay readable and flat.
 */
export function ChartStage({
  children,
  ocid,
  heightClass = "h-64",
  className = "",
  label,
}: ChartStageProps) {
  const { flat } = useAdminPrefs();
  return (
    <figure
      data-ocid={ocid}
      aria-label={label}
      className={`chart-stage m-0 ${heightClass} ${className}`}
    >
      {!flat && <span className="chart-floor" aria-hidden="true" />}
      {children}
    </figure>
  );
}

/** recharts animation flag + visual depth helpers for page charts. */
export function useChartDepth() {
  const { flat, reduced } = useAdminPrefs();
  return {
    flat,
    reduced,
    /** pass to recharts isAnimationActive */
    animate: !reduced,
    /** className for lines/areas/rings: glow + drop shadow only in 3D mode */
    glowClass: flat ? "" : "viz-glow",
    shadowClass: flat ? "" : "viz-shadow",
  };
}
