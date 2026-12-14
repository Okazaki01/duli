import { useAdminPrefs } from "../../hooks/useAdminPrefs";

interface Progress3DProps {
  /** 0-100 */
  value: number;
  /** accessible name, e.g. 学员 #0001 学习进度 */
  label: string;
  ocid?: string;
  className?: string;
  /** stagger index for the fill animation (60ms steps) */
  index?: number;
  showValue?: boolean;
}

/** Cylindrical progress bar: inset well + lit gold fill that grows in (static when reduced). */
export function Progress3D({
  value,
  label,
  ocid,
  className = "",
  index = 0,
  showValue = false,
}: Progress3DProps) {
  const { reduced } = useAdminPrefs();
  const pct = Math.max(0, Math.min(100, value));
  return (
    <div className={`flex min-w-0 items-center gap-2.5 ${className}`}>
      <span className="sr-only">{`${label} ${Math.round(pct)}%`}</span>
      <div
        aria-hidden="true"
        data-ocid={ocid}
        data-value={Math.round(pct)}
        className="progress-3d min-w-0 flex-1"
      >
        <div
          className={`progress-3d-fill ${reduced ? "" : "animate-progress-fill"}`}
          style={{ width: `${pct}%`, animationDelay: `${index * 60}ms` }}
        />
      </div>
      {showValue && (
        <span className="stat-number w-10 shrink-0 text-right text-xs text-foreground">
          {Math.round(pct)}%
        </span>
      )}
    </div>
  );
}
