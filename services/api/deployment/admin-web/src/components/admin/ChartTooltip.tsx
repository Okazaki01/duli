interface TooltipEntry {
  name?: string | number;
  value?: string | number | ReadonlyArray<string | number>;
  color?: string;
  dataKey?: string | number | ((obj: unknown) => unknown);
  payload?: unknown;
}

interface ChartTooltipProps {
  /** injected by recharts */
  active?: boolean;
  payload?: ReadonlyArray<TooltipEntry>;
  label?: string | number;
  /** unit appended to every value, e.g. 题 / % / 小时 */
  unit?: string;
  /** optional prefix shown before the label, e.g. 日期 */
  labelPrefix?: string;
  /** rename series by dataKey, e.g. { questions: "做题量" } */
  names?: Record<string, string>;
  decimals?: number;
}

function fmt(v: TooltipEntry["value"], decimals: number) {
  if (typeof v === "number") {
    return v.toLocaleString("zh-CN", {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    });
  }
  if (Array.isArray(v)) return v.join(" – ");
  return String(v ?? "");
}

/**
 * Glass tooltip for recharts. Use as `<Tooltip content={<ChartTooltip unit="题" />} />`;
 * recharts injects active / payload / label.
 */
export function ChartTooltip({
  active,
  payload,
  label,
  unit = "",
  labelPrefix,
  names,
  decimals = 0,
}: ChartTooltipProps) {
  if (!active || !payload || payload.length === 0) return null;
  return (
    <div
      className="chart-tooltip min-w-[9rem] px-3 py-2.5"
      data-ocid="admin.chart.tooltip"
    >
      {label !== undefined && label !== "" && (
        <p className="font-mono text-[11px] tracking-wider text-muted-foreground">
          {labelPrefix ? `${labelPrefix} ` : ""}
          {label}
        </p>
      )}
      <ul className="mt-1.5 flex flex-col gap-1">
        {payload.map((entry) => {
          const key = String(
            typeof entry.dataKey === "function"
              ? entry.name
              : (entry.dataKey ?? entry.name),
          );
          const name = names?.[key] ?? String(entry.name ?? key);
          return (
            <li
              key={key}
              className="flex items-center justify-between gap-4 text-xs"
            >
              <span className="flex items-center gap-1.5 text-muted-foreground">
                <span
                  className="h-2 w-2 rounded-[2px]"
                  style={{ backgroundColor: entry.color }}
                  aria-hidden="true"
                />
                {name}
              </span>
              <span className="stat-number text-sm text-foreground">
                {fmt(entry.value, decimals)}
                {unit && (
                  <span className="ml-0.5 text-[11px] text-muted-foreground">
                    {unit}
                  </span>
                )}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
