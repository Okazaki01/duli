export type GaugeLevel = "ok" | "high" | "critical";

export function levelFor(percent: number): GaugeLevel {
  if (percent >= 90) return "critical";
  if (percent >= 75) return "high";
  return "ok";
}

/** 270° arc, centre 60/60, radius 48: starts bottom-left, sweeps clockwise to bottom-right. */
const ARC = "M26.06 93.94 A48 48 0 1 1 93.94 93.94";
const TICKS = Array.from({ length: 11 }, (_, i) => {
  const angle = ((135 + i * 27) * Math.PI) / 180;
  const inner = i % 5 === 0 ? 34 : 37;
  return {
    id: `tick-${i}`,
    major: i % 5 === 0,
    x1: 60 + inner * Math.cos(angle),
    y1: 60 + inner * Math.sin(angle),
    x2: 60 + 40 * Math.cos(angle),
    y2: 60 + 40 * Math.sin(angle),
  };
});

interface ResourceGaugeProps {
  label: string;
  percent: number;
  detail: string;
  reduced: boolean;
  delayMs?: number;
  ocid: string;
}

/** Recessed radial gauge with a domed metal hub; the value arc draws in unless motion is reduced. */
export function ResourceGauge({
  label,
  percent,
  detail,
  ocid,
}: ResourceGaugeProps) {
  const clamped = Math.min(100, Math.max(0, percent));
  const offset = 1 - clamped / 100;
  const level = levelFor(clamped);

  return (
    <figure
      data-ocid={ocid}
      className="flex min-w-0 flex-col items-center"
      aria-label={`${label} 使用率 ${clamped}%`}
    >
      <div className="relative aspect-square w-full max-w-[148px]">
        <svg
          viewBox="0 0 120 120"
          className="h-full w-full"
          aria-hidden="true"
          focusable="false"
        >
          {TICKS.map((t) => (
            <line
              key={t.id}
              x1={t.x1}
              y1={t.y1}
              x2={t.x2}
              y2={t.y2}
              className="stroke-muted-foreground"
              strokeOpacity={t.major ? 0.55 : 0.25}
              strokeWidth={t.major ? 1.2 : 0.8}
              strokeLinecap="round"
            />
          ))}
          <path
            d={ARC}
            pathLength={1}
            fill="none"
            strokeWidth={8}
            strokeLinecap="round"
            className="gauge-track"
          />
          <path
            d={ARC}
            pathLength={1}
            fill="none"
            strokeWidth={8}
            strokeLinecap="round"
            strokeDasharray="1 1"
            data-level={level}
            strokeDashoffset={offset}
            className="gauge-value"
          />
        </svg>
        <div className="gauge-hub absolute inset-[26%] flex flex-col items-center justify-center">
          <span className="font-display text-xl font-semibold tabular-nums leading-none text-foreground md:text-[22px]">
            {clamped}
            <span className="ml-0.5 text-[11px] font-normal text-muted-foreground">
              %
            </span>
          </span>
        </div>
        <span className="absolute bottom-[6%] left-1/2 -translate-x-1/2 font-mono text-[11px] uppercase tracking-[0.16em] text-primary">
          {label}
        </span>
      </div>
      <figcaption className="mt-1 text-center font-mono text-[11px] tabular-nums text-muted-foreground">
        {detail}
      </figcaption>
    </figure>
  );
}
