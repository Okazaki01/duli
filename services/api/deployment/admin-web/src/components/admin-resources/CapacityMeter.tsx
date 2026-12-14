import type { CSSProperties } from "react";

const CELL_IDS = Array.from({ length: 20 }, (_, i) => `cell-${i}`);

interface CapacityMeterProps {
  label: string;
  usedGb: number;
  totalGb: number;
  reduced: boolean;
  ocid: string;
}

/** Segmented 20-cell capacity bar; lit cells rise in one after another unless motion is reduced. */
export function CapacityMeter({
  label,
  usedGb,
  totalGb,
  reduced,
  ocid,
}: CapacityMeterProps) {
  const percent = totalGb > 0 ? Math.round((usedGb / totalGb) * 100) : 0;
  const lit = Math.round(percent / 5);

  return (
    <div data-ocid={ocid} className="min-w-0">
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <span className="font-mono text-[11px] uppercase tracking-[0.16em] text-primary">
          {label}
        </span>
        <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
          <span className="text-foreground">{usedGb} GB</span> / {totalGb} GB ·{" "}
          {percent}%
        </span>
      </div>
      <div
        className="capacity-cells"
        role="meter"
        aria-label={`${label} 使用率`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
      >
        {CELL_IDS.map((id, i) => {
          const on = i < lit;
          const style: CSSProperties | undefined =
            on && !reduced
              ? { animationDelay: `${300 + i * 45}ms` }
              : undefined;
          return (
            <span
              key={id}
              data-on={on ? "true" : "false"}
              style={style}
              className={`capacity-cell ${on && !reduced ? "animate-cell-in" : ""}`}
            />
          );
        })}
      </div>
    </div>
  );
}
