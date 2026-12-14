import {
  useEffect,
  useRef,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { useMotionEnabled } from "../motion";

const fullTurn = Math.PI * 2;
const maximumSpeed = 4.5;
const stopRadiusRatio = 0.43;

type RotorControl = {
  adjust(delta: number): void;
  drive(speed: number): void;
  beginDrag(): void;
  stop(): void;
};

function drawOuterRing(ctx: CanvasRenderingContext2D, size: number) {
  const r = size * stopRadiusRatio;
  ctx.save();
  ctx.translate(size / 2, size / 2);

  // The cutout leaves the subject progress arcs and numerical readout fixed.
  ctx.beginPath();
  ctx.arc(0, 0, r * 1.08, 0, fullTurn);
  ctx.arc(0, 0, r * 0.844, 0, fullTurn, true);
  ctx.clip("evenodd");

  const metal = ctx.createConicGradient(Math.PI / 10, 0, 0);
  for (const [position, color] of [
    [0, "#191b23"],
    [0.1, "#48515a"],
    [0.22, "#1c1e27"],
    [0.39, "#27262c"],
    [0.54, "#714638"],
    [0.63, "#2b2c32"],
    [0.78, "#62666a"],
    [0.91, "#34343a"],
    [1, "#191b23"],
  ] as [number, string][])
    metal.addColorStop(position, color);

  const polygon = (radius: number, fill: string | CanvasGradient) => {
    ctx.beginPath();
    for (let index = 0; index < 24; index++) {
      const angle = ((index + 0.5) * fullTurn) / 24;
      const x = Math.cos(angle) * r * radius,
        y = Math.sin(angle) * r * radius;
      if (index === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
  };
  const ring = (
    radius: number,
    stroke: string | CanvasGradient,
    width = 1,
    start = 0,
    end = fullTurn,
  ) => {
    ctx.beginPath();
    ctx.arc(0, 0, r * radius, start, end);
    ctx.strokeStyle = stroke;
    ctx.lineWidth = width;
    ctx.stroke();
  };

  polygon(1.05, metal);
  polygon(0.988, "#111318");
  ring(0.976, "#808286");
  ring(0.961, "#050608", 2);
  ring(0.945, metal, r * 0.028);
  const face = ctx.createRadialGradient(-r * 0.36, -r * 0.72, 0, 0, 0, r);
  face.addColorStop(0, "#414751");
  face.addColorStop(0.62, "#222630");
  face.addColorStop(1, "#15191f");
  ctx.fillStyle = face;
  ctx.beginPath();
  ctx.arc(0, 0, r * 0.924, 0, fullTurn);
  ctx.fill();

  for (let index = 0; index < 120; index++) {
    const angle = (fullTurn * index) / 120,
      major = index % 5 === 0;
    ctx.beginPath();
    ctx.strokeStyle = major ? "#b3adb0" : "#6a707a";
    ctx.lineWidth = major ? 1.2 : 0.62;
    ctx.moveTo(
      Math.cos(angle) * r * (major ? 0.873 : 0.899),
      Math.sin(angle) * r * (major ? 0.873 : 0.899),
    );
    ctx.lineTo(Math.cos(angle) * r * 0.922, Math.sin(angle) * r * 0.922);
    ctx.stroke();
  }
  ring(0.849, "#06080b", 3);
  for (let index = 0; index < 10; index++)
    ring(0.989 + index * 0.004, index % 2 ? "#c3b6a817" : "#080b102b", 0.65);
  ring(0.977, "#c8e4e5a3", 1.25, Math.PI * 1.13, Math.PI * 1.55);
  ring(0.977, "#ffad80b0", 1.15, 0.1, 0.72);

  // The single inset marks the physical bezel rotation without moving the data.
  ctx.save();
  ctx.rotate(-Math.PI / 2);
  ctx.beginPath();
  ctx.moveTo(r * 0.93, 0);
  ctx.lineTo(r * 0.908, -r * 0.011);
  ctx.lineTo(r * 0.908, r * 0.011);
  ctx.closePath();
  ctx.shadowColor = "#ff9b73";
  ctx.shadowBlur = 5;
  ctx.fillStyle = "#ffb998";
  ctx.fill();
  ctx.restore();
  for (let index = 0; index < 6; index++) {
    ctx.save();
    ctx.rotate(((index + 0.5) * Math.PI) / 3);
    ctx.translate(r * 0.938, 0);
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.014, 0, fullTurn);
    ctx.fillStyle = "#0b0e12";
    ctx.fill();
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.0155, 0.6, 3.5);
    ctx.strokeStyle = "#85888d";
    ctx.lineWidth = 0.75;
    ctx.stroke();
    ctx.restore();
  }
  ctx.restore();
}

/** The visible wheel turns without changing the fixed subject arcs or labels. */
export function useDialRotor(
  plotRef: RefObject<HTMLElement | null>,
  rotorRef: RefObject<HTMLDivElement | null>,
) {
  const motionEnabled = useMotionEnabled();
  const control = useRef<RotorControl | null>(null);
  const savedAngle = useRef(0);
  const drag = useRef<{
    id: number;
    startX: number;
    startY: number;
    lastX: number;
    lastTime: number;
    active: boolean;
  } | null>(null);

  useEffect(() => {
    const plot = plotRef.current,
      rotor = rotorRef.current;
    if (!plot || !rotor) return;
    let velocity = 0,
      animation = 0,
      previousFrame: number | null = null;
    let previousSample: { angle: number; at: number } | null = null;
    let pointer: { x: number; y: number } | null = null;
    let lastReportedEnergy = -1,
      lastReportedSign = 0,
      lastReportedAt = 0;
    let reportTimer: ReturnType<typeof setTimeout> | undefined;

    const report = (force = false) => {
      const energy = Math.min(1, Math.abs(velocity) / maximumSpeed),
        sign = Math.sign(velocity);
      const now = performance.now();
      if (
        !force &&
        sign === lastReportedSign &&
        Math.abs(energy - lastReportedEnergy) < 0.004
      )
        return;
      if (!force && sign === lastReportedSign && now - lastReportedAt < 80) {
        if (!reportTimer)
          reportTimer = setTimeout(
            () => {
              reportTimer = undefined;
              report();
            },
            80 - (now - lastReportedAt),
          );
        return;
      }
      clearTimeout(reportTimer);
      reportTimer = undefined;
      lastReportedEnergy = energy;
      lastReportedSign = sign;
      lastReportedAt = now;
      plot.dataset.rotorVelocity = velocity.toFixed(3);
      plot.dataset.rotorEnergy = energy.toFixed(3);
      window.dispatchEvent(
        new CustomEvent("duli:rotor", { detail: { energy, velocity } }),
      );
    };

    const tick = (at: number) => {
      if (previousFrame !== null)
        savedAngle.current =
          (savedAngle.current +
            velocity *
              Math.min(0.05, Math.max(0, (at - previousFrame) / 1000))) %
          fullTurn;
      previousFrame = at;
      rotor.style.transform = `rotate(${savedAngle.current}rad)`;
      animation = requestAnimationFrame(tick);
    };

    const changeSpeed = (next: number) => {
      const oldVelocity = velocity;
      velocity = Math.max(-maximumSpeed, Math.min(maximumSpeed, next));
      if (Math.abs(velocity) < 0.0001) velocity = 0;
      plot.dataset.rotorActive = String(velocity !== 0);
      if (!velocity) {
        cancelAnimationFrame(animation);
        animation = 0;
        previousFrame = null;
        if (oldVelocity !== 0) report(true);
      } else {
        report(
          oldVelocity === 0 || Math.sign(oldVelocity) !== Math.sign(velocity),
        );
        if (!animation) animation = requestAnimationFrame(tick);
      }
    };

    const inside = (x: number, y: number) => {
      const rect = plot.getBoundingClientRect();
      const dx = x - (rect.left + rect.width / 2),
        dy = y - (rect.top + rect.height / 2);
      return {
        angle: Math.atan2(dy, dx),
        within:
          Math.hypot(dx, dy) <=
          Math.min(rect.width, rect.height) * stopRadiusRatio,
      };
    };

    const pointerMove = (event: PointerEvent) => {
      if (event.pointerType !== "mouse" || drag.current) return;
      pointer = { x: event.clientX, y: event.clientY };
      const position = inside(pointer.x, pointer.y),
        now = performance.now();
      if (position.within) {
        previousSample = null;
        changeSpeed(0);
        return;
      }
      const sample = previousSample;
      previousSample = { angle: position.angle, at: now };
      // Rebase after a pause so returning to the window cannot produce a jump.
      if (!sample || now - sample.at > 250) return;
      const delta = Math.atan2(
        Math.sin(position.angle - sample.angle),
        Math.cos(position.angle - sample.angle),
      );
      if (Math.abs(delta) < 0.0001) return;
      const seconds = Math.max(0.016, (now - sample.at) / 1000);
      const measured = Math.max(
        -maximumSpeed,
        Math.min(maximumSpeed, delta / seconds),
      );
      const next =
        velocity !== 0 && Math.sign(velocity) === Math.sign(measured)
          ? velocity * 0.3 + measured * 0.7
          : measured;
      changeSpeed(next);
    };

    const rebase = () => {
      previousSample = null;
      if (pointer && inside(pointer.x, pointer.y).within) changeSpeed(0);
    };
    const resetSample = () => {
      previousSample = null;
    };
    let pixelSize = 0;
    const resize = () => {
      const size = plot.clientWidth;
      if (!size) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const nextPixels = Math.round(size * dpr);
      if (nextPixels === pixelSize) {
        rebase();
        return;
      }
      pixelSize = nextPixels;
      const canvas = document.createElement("canvas");
      canvas.width = nextPixels;
      canvas.height = canvas.width;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawOuterRing(ctx, size);
      rotor.style.backgroundImage = `url("${canvas.toDataURL("image/png")}")`;
      rebase();
    };

    const observer = new ResizeObserver(resize);
    observer.observe(plot);
    resize();
    rotor.style.transform = `rotate(${savedAngle.current}rad)`;
    plot.dataset.rotorActive = "false";
    report(true);
    if (motionEnabled) {
      window.addEventListener("pointermove", pointerMove, { passive: true });
      window.addEventListener("scroll", rebase, {
        passive: true,
        capture: true,
      });
      window.addEventListener("blur", resetSample);
      document.documentElement.addEventListener("pointerleave", resetSample);
      control.current = {
        adjust(delta) {
          previousSample = null;
          changeSpeed(velocity + delta);
        },
        drive(speed) {
          previousSample = null;
          changeSpeed(speed);
        },
        beginDrag() {
          previousSample = null;
          pointer = null;
        },
        stop() {
          previousSample = null;
          changeSpeed(0);
        },
      };
    } else control.current = null;

    return () => {
      observer.disconnect();
      cancelAnimationFrame(animation);
      clearTimeout(reportTimer);
      window.removeEventListener("pointermove", pointerMove);
      window.removeEventListener("scroll", rebase, true);
      window.removeEventListener("blur", resetSample);
      document.documentElement.removeEventListener("pointerleave", resetSample);
      control.current = null;
      drag.current = null;
      velocity = 0;
      plot.dataset.rotorActive = "false";
      report(true);
    };
  }, [motionEnabled, plotRef, rotorRef]);

  const onRotorKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || !control.current) return;
    if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      event.preventDefault();
      control.current.adjust(1);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      event.preventDefault();
      control.current.adjust(-1);
    } else if (event.key === " " || event.key === "Home") {
      event.preventDefault();
      control.current.stop();
    }
  };
  const onTouchStart = (event: ReactPointerEvent<HTMLElement>) => {
    if (!control.current || event.pointerType !== "touch" || event.button !== 0)
      return;
    if ((event.target as Element).closest("button, input, select, textarea"))
      return;
    const rect = plotRef.current?.getBoundingClientRect();
    if (!rect) return;
    const radius = Math.min(rect.width, rect.height) * stopRadiusRatio;
    if (
      Math.hypot(
        event.clientX - rect.left - rect.width / 2,
        event.clientY - rect.top - rect.height / 2,
      ) <= radius
    ) {
      control.current.stop();
      return;
    }
    drag.current = {
      id: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastTime: performance.now(),
      active: false,
    };
    control.current.beginDrag();
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onTouchMove = (event: ReactPointerEvent<HTMLElement>) => {
    const current = drag.current;
    if (!current || current.id !== event.pointerId || !control.current) return;
    const box = plotRef.current?.getBoundingClientRect();
    if (
      box &&
      Math.hypot(
        event.clientX - box.left - box.width / 2,
        event.clientY - box.top - box.height / 2,
      ) <=
        Math.min(box.width, box.height) * stopRadiusRatio
    ) {
      drag.current = null;
      control.current.stop();
      return;
    }
    const now = performance.now(),
      deltaX = event.clientX - current.lastX;
    const totalX = event.clientX - current.startX,
      totalY = event.clientY - current.startY;
    if (
      !current.active &&
      Math.abs(totalX) > 6 &&
      Math.abs(totalX) > Math.abs(totalY) * 1.2
    )
      current.active = true;
    if (current.active && Math.abs(deltaX) > 0.1)
      control.current.drive(
        (deltaX / Math.max(0.016, (now - current.lastTime) / 1000)) * 0.012,
      );
    current.lastX = event.clientX;
    current.lastTime = now;
  };
  const onTouchEnd = (event: ReactPointerEvent<HTMLElement>) => {
    if (drag.current?.id === event.pointerId) {
      drag.current = null;
      control.current?.beginDrag();
    }
  };
  return {
    onRotorKey,
    onTouchStart,
    onTouchMove,
    onTouchEnd,
  };
}
