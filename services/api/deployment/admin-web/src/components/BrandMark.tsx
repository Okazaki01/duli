const SPOKES = [0, 60, 120, 180, 240, 300].map((deg) => {
  const a = ((deg - 90) * Math.PI) / 180;
  return {
    deg,
    x1: 16 + Math.cos(a) * 4.5,
    y1: 16 + Math.sin(a) * 4.5,
    x2: 16 + Math.cos(a) * 11,
    y2: 16 + Math.sin(a) * 11,
  };
});

export function BrandMark({ className = "h-7 w-7" }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} aria-hidden="true">
      <polygon
        points="16,2 28.1,9 28.1,23 16,30 3.9,23 3.9,9"
        className="fill-card stroke-primary/70"
        strokeWidth="1.2"
      />
      {SPOKES.map((s) => (
        <line
          key={s.deg}
          x1={s.x1}
          y1={s.y1}
          x2={s.x2}
          y2={s.y2}
          className="stroke-primary"
          strokeWidth="1.3"
          strokeLinecap="round"
        />
      ))}
      <circle cx="16" cy="16" r="2.6" className="fill-accent" />
    </svg>
  );
}

export function BrandLogo() {
  return (
    <span className="flex items-center gap-2.5">
      <BrandMark />
      <span className="font-display text-[15px] font-semibold tracking-wide text-foreground">
        独砺 <span className="text-muted-foreground">DULI</span>
      </span>
    </span>
  );
}
