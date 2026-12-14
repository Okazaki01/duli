import { useEffect, useRef, useState } from "react";
import { useAdminPrefs } from "../../hooks/useAdminPrefs";

interface AnimatedNumberProps {
  value: number;
  decimals?: number;
  /** ms, default 1200 */
  duration?: number;
  className?: string;
  /** thousands separators (zh-CN), default true */
  grouping?: boolean;
}

function format(n: number, decimals: number, grouping: boolean) {
  return n.toLocaleString("zh-CN", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
    useGrouping: grouping,
  });
}

const easeOutCubic = (t: number) => 1 - (1 - t) ** 3;

/** Rolling counter from the previous value to `value`; renders the final value at once under reduced motion. */
export function AnimatedNumber({
  value,
  decimals = 0,
  duration = 1200,
  className = "",
  grouping = true,
}: AnimatedNumberProps) {
  const { reduced } = useAdminPrefs();
  const [display, setDisplay] = useState(reduced ? value : 0);
  const fromRef = useRef(reduced ? value : 0);

  useEffect(() => {
    if (reduced) {
      fromRef.current = value;
      setDisplay(value);
      return;
    }
    const from = fromRef.current;
    let frame = 0;
    const start = performance.now();
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / duration);
      const current = from + (value - from) * easeOutCubic(t);
      fromRef.current = current;
      setDisplay(current);
      if (t < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [value, duration, reduced]);

  return (
    <span className={`stat-number ${className}`}>
      <span aria-hidden="true">{format(display, decimals, grouping)}</span>
      <span className="sr-only">{format(value, decimals, grouping)}</span>
    </span>
  );
}
