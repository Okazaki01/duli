import { useId } from "react";
import { VIZ } from "./ChartStage";

export interface Bar3DShapeProps {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  /** flat look: single gradient face, no facets */
  flat?: boolean;
  /** dimmed bar, e.g. target / remaining */
  muted?: boolean;
}

/**
 * Custom recharts bar shape: lit front face, lighter top parallelogram and darker side facet.
 * Use as `<Bar shape={<Bar3DShape flat={flat} />} />`; recharts injects x / y / width / height.
 */
export function Bar3DShape({
  x = 0,
  y = 0,
  width = 0,
  height = 0,
  flat = false,
  muted = false,
}: Bar3DShapeProps) {
  const id = useId().replace(/:/g, "");
  if (width <= 0 || height <= 0) return null;
  const depth = flat ? 0 : Math.min(8, width * 0.28);
  const opacity = muted ? 0.32 : 1;
  return (
    <g opacity={opacity}>
      <defs>
        <linearGradient id={`face-${id}`} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stopColor={VIZ.faceLo} />
          <stop offset="45%" stopColor={VIZ.faceHi} />
          <stop offset="100%" stopColor={VIZ.faceLo} />
        </linearGradient>
      </defs>
      {depth > 0 && (
        <>
          <polygon
            points={`${x + width},${y} ${x + width + depth},${y - depth} ${x + width + depth},${y + height - depth} ${x + width},${y + height}`}
            fill={VIZ.side}
          />
          <polygon
            points={`${x},${y} ${x + depth},${y - depth} ${x + width + depth},${y - depth} ${x + width},${y}`}
            fill={VIZ.top}
            opacity={0.85}
          />
        </>
      )}
      <rect
        x={x}
        y={y}
        width={width}
        height={height}
        fill={`url(#face-${id})`}
        rx={flat ? 2 : 0}
      />
    </g>
  );
}
