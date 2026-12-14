type FeedbackStatus = "待处理" | "已处理";

const TONE: Record<FeedbackStatus, string> = {
  待处理: "text-warning border-warning/40",
  已处理: "text-success border-success/40",
};

interface StatusDotProps {
  status: FeedbackStatus;
  ocid?: string;
  /** show the bordered badge with label (default) or only the glowing dot */
  bare?: boolean;
}

/** Glowing status dot; 待处理 pulses softly (calmed by reduced motion CSS). */
export function StatusDot({ status, ocid, bare = false }: StatusDotProps) {
  const pending = status === "待处理";
  const dot = (
    <span
      aria-hidden="true"
      className={`status-dot shrink-0 ${pending ? "animate-status-pulse" : ""}`}
    />
  );
  if (bare) {
    return (
      <span
        data-ocid={ocid}
        className={`inline-flex ${TONE[status]}`}
        title={status}
      >
        {dot}
        <span className="sr-only">{status}</span>
      </span>
    );
  }
  return (
    <span
      data-ocid={ocid}
      className={`inline-flex h-6 items-center gap-1.5 rounded-sm border px-1.5 font-mono text-[11px] ${TONE[status]}`}
    >
      {dot}
      {status}
    </span>
  );
}
