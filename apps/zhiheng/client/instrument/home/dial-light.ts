export function drawPointer(
  ctx: CanvasRenderingContext2D,
  size: number,
  angle: number,
  phase: number,
  direction: number,
  parked: boolean,
) {
  const r = size * 0.43;
  ctx.save();
  ctx.translate(size / 2, size / 2);
  const energy = Math.sin(phase * Math.PI);
  if (energy > 0.001) {
    // Six aperture leaves pivot outside the central readout; labels stay still.
    for (let index = 0; index < 6; index++) {
      const pivot = (index * Math.PI) / 3 - 0.12;
      ctx.save();
      ctx.rotate(pivot);
      const innerRadius = (0.615 - 0.075 * energy) * r;
      ctx.beginPath();
      ctx.arc(0, 0, r * 0.685, -0.56, 0.26);
      ctx.lineTo(
        Math.cos(0.46 + 0.14 * energy) * innerRadius,
        Math.sin(0.46 + 0.14 * energy) * innerRadius,
      );
      ctx.arc(
        0,
        0,
        innerRadius,
        0.46 + 0.14 * energy,
        -0.19 + 0.14 * energy,
        true,
      );
      ctx.closePath();
      const leaf = ctx.createLinearGradient(
        r * 0.44,
        -r * 0.32,
        r * 0.69,
        r * 0.16,
      );
      leaf.addColorStop(0, `rgba(111,147,158,${0.18 * energy})`);
      leaf.addColorStop(0.62, `rgba(154,173,183,${0.29 * energy})`);
      leaf.addColorStop(1, `rgba(239,181,132,${0.33 * energy})`);
      ctx.fillStyle = leaf;
      ctx.fill();
      ctx.restore();
    }
    for (let index = 0; index < 8; index++) {
      const end = angle - direction * index * 0.056;
      const start = end - direction * 0.04;
      ctx.beginPath();
      ctx.arc(0, 0, r * 0.957, Math.min(start, end), Math.max(start, end));
      ctx.lineWidth = 2.1;
      ctx.strokeStyle = `rgba(198,239,235,${(1 - index / 8) * energy * 0.78})`;
      ctx.stroke();
    }
    // A short trail follows the actual angular path of the indicator.
    for (let i = 23; i >= 0; i--) {
      const start = angle - direction * i * 0.022 * energy;
      ctx.beginPath();
      ctx.arc(
        0,
        0,
        r * 0.67,
        Math.min(start, start - direction * 0.026),
        Math.max(start, start - direction * 0.026),
      );
      ctx.strokeStyle = `rgba(255,161,107,${(1 - i / 24) * energy * 0.76})`;
      ctx.lineWidth = 2.5;
      ctx.stroke();
    }
    const echo = 1 - Math.pow(1 - phase, 2);
    ctx.beginPath();
    ctx.arc(0, 0, r * (0.55 + 0.36 * echo), 0, 2 * Math.PI);
    ctx.lineWidth = 0.8;
    ctx.strokeStyle = `rgba(128,204,216,${energy * 0.32})`;
    ctx.stroke();
  }
  ctx.rotate(angle);
  ctx.globalAlpha = parked ? 0.42 : 1;
  const shine = ctx.createRadialGradient(
    r * 0.654,
    0,
    0,
    r * 0.654,
    0,
    r * 0.135,
  );
  shine.addColorStop(0, "rgba(255,188,127,.55)");
  shine.addColorStop(0.35, "rgba(255,126,70,.22)");
  shine.addColorStop(1, "rgba(255,126,70,0)");
  ctx.fillStyle = shine;
  ctx.fillRect(r * 0.49, -r * 0.15, r * 0.33, r * 0.3);
  ctx.beginPath();
  ctx.moveTo(r * 0.622, 0);
  ctx.lineTo(r * 0.684, -r * 0.022);
  ctx.lineTo(r * 0.684, r * 0.022);
  ctx.closePath();
  ctx.shadowColor = "#ff8551";
  ctx.shadowBlur = 5 + energy * 5;
  ctx.fillStyle = "#ffd2a0";
  ctx.fill();
  ctx.restore();
}
