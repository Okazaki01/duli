import { useEffect, useRef } from "react";
import { useMotionEnabled } from "../motion";

export function FolioArt({ pulse }: { pulse: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const moving = useMotionEnabled();
  const played = useRef(-1);
  useEffect(() => {
    const canvas = ref.current;
    const screen = canvas?.getContext("2d");
    const base = document.createElement("canvas");
    const ctx = base.getContext("2d");
    if (!canvas || !screen || !ctx) return;
    const animate = moving && played.current !== pulse;
    played.current = pulse;
    let frame = 0,
      previousWidth = 0,
      previousHeight = 0;
    const began = performance.now();
    const draw = () => {
      const w = canvas.clientWidth,
        h = canvas.clientHeight;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      if (
        !w ||
        !h ||
        (previousWidth === Math.round(w * dpr) &&
          previousHeight === Math.round(h * dpr))
      )
        return;
      previousWidth = Math.round(w * dpr);
      previousHeight = Math.round(h * dpr);
      cancelAnimationFrame(frame);
      canvas.width = base.width = previousWidth;
      canvas.height = base.height = previousHeight;
      ctx.scale(dpr, dpr);
      for (let line = 0; line < 64; line++) {
        const v = line / 63,
          fold = (v - 0.5) * 2;
        const light = ctx.createLinearGradient(0, 0, w, h * 0.15);
        light.addColorStop(0, "rgba(154,197,203,0)");
        light.addColorStop(0.4, `rgba(105,156,165,${0.26 + 0.24 * v})`);
        light.addColorStop(0.67, `rgba(247,197,146,${0.32 + 0.48 * v})`);
        light.addColorStop(0.82, `rgba(255,151,113,${0.36 + 0.52 * v})`);
        light.addColorStop(1, "rgba(189,126,106,.33)");
        ctx.strokeStyle = light;
        ctx.lineWidth = line % 7 === 0 ? 1.2 : 0.72;
        ctx.beginPath();
        for (let i = 0; i <= 94; i++) {
          const u = i / 94;
          const x =
            w * (-0.08 + 1.2 * u + 0.062 * fold * Math.sin(Math.PI * u));
          const mid =
            0.83 - 0.51 * u + 0.245 * Math.sin(2 * Math.PI * (u * 0.93 - 0.07));
          const y =
            h *
            (mid +
              fold *
                (0.07 + 0.25 * Math.sin(Math.PI * u)) *
                Math.cos(Math.PI * (1.12 * u + 0.24)) +
              0.075 * fold * fold * Math.sin(Math.PI * u));
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
      const paint = (timestamp: number) => {
        const t = animate
          ? Math.min(1, Math.max(0, (timestamp - began) / 1280))
          : 1;
        screen.setTransform(1, 0, 0, 1, 0, 0);
        screen.clearRect(0, 0, canvas.width, canvas.height);
        screen.drawImage(base, 0, 0);
        if (t >= 1) return;
        const center = (-0.28 + 1.62 * t) * canvas.width,
          spread = canvas.width * 0.17;
        const glint = screen.createLinearGradient(
          center - spread,
          0,
          center + spread,
          0,
        );
        glint.addColorStop(0, "rgba(176,231,235,0)");
        glint.addColorStop(0.41, "rgba(160,218,225,.48)");
        glint.addColorStop(0.54, "rgba(255,233,196,.88)");
        glint.addColorStop(0.66, "rgba(255,172,124,.4)");
        glint.addColorStop(1, "rgba(255,171,135,0)");
        screen.save();
        screen.globalCompositeOperation = "source-atop";
        screen.fillStyle = glint;
        screen.fillRect(center - spread, 0, spread * 2, canvas.height);
        screen.restore();
        frame = requestAnimationFrame(paint);
      };
      paint(performance.now());
    };
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [moving, pulse]);
  return (
    <div className="folio-art" aria-hidden="true">
      <canvas ref={ref} />
    </div>
  );
}
