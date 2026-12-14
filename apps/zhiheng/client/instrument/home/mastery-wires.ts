export type Point = { x: number; y: number };
export type MasteryGeometry = {
  core: Point;
  radius: number;
  paths: Map<string, Point[]>;
  width: number;
  height: number;
};

export function measureMastery(
  stage: HTMLElement,
  core: HTMLElement,
  nodes: Map<string, HTMLButtonElement>,
): MasteryGeometry {
  const bounds = stage.getBoundingClientRect();
  const center = core.getBoundingClientRect();
  const entries = [...nodes].map(([id, node]) => {
    const box = node.getBoundingClientRect();
    return {
      id,
      left: box.left - bounds.left,
      top: box.top - bounds.top,
      bottom: box.bottom - bounds.top,
      centerY: (box.top + box.bottom) / 2 - bounds.top,
    };
  });
  const coreBox = {
    left: center.left - bounds.left,
    right: center.right - bounds.left,
    top: center.top - bounds.top,
    bottom: center.bottom - bounds.top,
  };
  const corePoint = {
    x: (coreBox.left + coreBox.right) / 2,
    y: (coreBox.top + coreBox.bottom) / 2,
  };
  const firstTop = Math.min(...entries.map((item) => item.top));
  const firstRow = entries.filter((item) => Math.abs(item.top - firstTop) < 2);
  const nextTop = Math.min(
    ...entries
      .filter((item) => item.top > firstTop + 2)
      .map((item) => item.top),
  );
  const firstBottom = Math.max(...firstRow.map((item) => item.bottom));
  const busY = Number.isFinite(nextTop)
    ? (firstBottom + nextTop) / 2
    : firstBottom + 10;
  const firstLeft = Math.min(...entries.map((item) => item.left));
  const verticalLayout = coreBox.bottom <= firstTop;
  const start = verticalLayout
    ? { x: corePoint.x, y: coreBox.bottom - 3 }
    : { x: coreBox.right - 4, y: corePoint.y };
  const departureY = verticalLayout
    ? (coreBox.bottom + firstTop) / 2
    : corePoint.y;
  const inputX = Math.max(3, firstLeft - 10);
  const paths = new Map<string, Point[]>();
  for (const entry of entries) {
    const gutter = Math.max(3, entry.left - 10);
    const route = [start];
    if (verticalLayout)
      route.push({ x: start.x, y: departureY }, { x: inputX, y: departureY });
    else route.push({ x: inputX, y: start.y });
    route.push(
      { x: inputX, y: busY },
      { x: gutter, y: busY },
      { x: gutter, y: entry.centerY },
      { x: entry.left, y: entry.centerY },
    );
    paths.set(
      entry.id,
      route.filter(
        (point, index) =>
          index === 0 ||
          point.x !== route[index - 1].x ||
          point.y !== route[index - 1].y,
      ),
    );
  }
  return {
    core: corePoint,
    radius: center.width / 2,
    paths,
    width: bounds.width,
    height: bounds.height,
  };
}

function pointAlong(
  path: Point[],
  distance: number,
): { point: Point; normal: Point } {
  let remaining = Math.max(0, distance);
  for (let index = 1; index < path.length; index++) {
    const from = path[index - 1],
      to = path[index],
      length = Math.hypot(to.x - from.x, to.y - from.y);
    if (!length) continue;
    if (remaining <= length || index === path.length - 1) {
      const amount = Math.min(1, remaining / length);
      return {
        point: {
          x: from.x + (to.x - from.x) * amount,
          y: from.y + (to.y - from.y) * amount,
        },
        normal: { x: -(to.y - from.y) / length, y: (to.x - from.x) / length },
      };
    }
    remaining -= length;
  }
  return { point: path.at(-1)!, normal: { x: 0, y: 1 } };
}
const pathLength = (path: Point[]) =>
  path
    .slice(1)
    .reduce(
      (total, point, index) =>
        total + Math.hypot(point.x - path[index].x, point.y - path[index].y),
      0,
    );

function trace(ctx: CanvasRenderingContext2D, path: Point[]) {
  ctx.beginPath();
  ctx.moveTo(path[0].x, path[0].y);
  for (const point of path.slice(1)) ctx.lineTo(point.x, point.y);
  ctx.stroke();
}

export function drawMasteryNetwork(
  canvas: HTMLCanvasElement,
  geometry: MasteryGeometry,
  selected: string | null,
  elapsed: number | null,
) {
  const factor = Math.min(2, window.devicePixelRatio || 1);
  const width = Math.round(geometry.width * factor),
    height = Math.round(geometry.height * factor);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const sourceContext = canvas.getContext("2d");
  if (!sourceContext) return;
  const ctx: CanvasRenderingContext2D = sourceContext;
  ctx.setTransform(factor, 0, 0, factor, 0, 0);
  ctx.clearRect(0, 0, geometry.width, geometry.height);
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.strokeStyle = "#07090ce8";
  ctx.lineWidth = 4;
  for (const path of geometry.paths.values()) trace(ctx, path);
  for (const [id, path] of geometry.paths) {
    ctx.strokeStyle = "#83bec4b8";
    ctx.lineWidth = 1.25;
    trace(ctx, path);
    const target = path.at(-1)!;
    ctx.fillStyle = id === selected ? "#ffd2b2" : "#89b8bd";
    ctx.fillRect(target.x - 1.8, target.y - 1.8, 3.6, 3.6);
  }
  const chosen = selected ? geometry.paths.get(selected) : undefined;
  if (chosen) {
    ctx.strokeStyle = "#ffb896";
    ctx.lineWidth = 1.8;
    trace(ctx, chosen);
  }
  if (!selected || elapsed === null) return;
  const selectedPath = geometry.paths.get(selected);
  if (!selectedPath) return;
  const path: Point[] = selectedPath,
    sinceActivation: number = elapsed;
  const rise = Math.min(1, elapsed / 140),
    fade = Math.max(0, 1 - Math.max(0, elapsed - 340) / 220);
  const charge = rise * fade;
  if (charge > 0) {
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    ctx.shadowColor = "#ffc08c";
    ctx.shadowBlur = 20 * charge;
    ctx.strokeStyle = `rgba(255,183,132,${charge * 0.72})`;
    ctx.lineWidth = 2.8 * charge + 1;
    for (let index = 0; index < 16; index++) {
      const angle = (index * Math.PI) / 8,
        begin = geometry.radius * 0.86,
        end = geometry.radius * (1.06 + 0.15 * charge);
      ctx.beginPath();
      ctx.moveTo(
        geometry.core.x + Math.cos(angle) * begin,
        geometry.core.y + Math.sin(angle) * begin,
      );
      ctx.lineTo(
        geometry.core.x + Math.cos(angle + 0.025) * end,
        geometry.core.y + Math.sin(angle + 0.025) * end,
      );
      ctx.stroke();
    }
    ctx.restore();
  }
  const progress = Math.max(0, Math.min(1, (elapsed - 170) / 500));
  if (progress <= 0) return;
  const total = pathLength(path),
    head = total * progress,
    tail = Math.max(0, head - 190),
    power = Math.sin(Math.PI * progress) * 0.3 + 0.7;
  ctx.save();
  ctx.globalCompositeOperation = "lighter";
  function filament(
    width: number,
    color: string,
    blur: number,
    offset: number,
  ) {
    ctx.beginPath();
    for (let distance = tail; distance <= head; distance += 3) {
      const { point, normal } = pointAlong(path, distance);
      const envelope = Math.min(
        1,
        (distance - tail) / 22,
        (head - distance + 3) / 16,
      );
      const jag =
        (Math.sin(distance * 0.17 + sinceActivation * 0.013 + offset) * 2.2 +
          Math.sin(distance * 0.36 - offset) * 0.95) *
        envelope;
      const x = point.x + normal.x * jag,
        y = point.y + normal.y * jag;
      if (distance === tail) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    const end = pointAlong(path, head).point;
    ctx.lineTo(end.x, end.y);
    ctx.lineWidth = width;
    ctx.strokeStyle = color;
    ctx.shadowColor = "#ffb47d";
    ctx.shadowBlur = blur;
    ctx.stroke();
  }
  ctx.globalAlpha = 0.32 * power;
  filament(14, "#ff9a67", 24, 0);
  ctx.globalAlpha = 0.68 * power;
  filament(6, "#ffbf8a", 10, 1);
  ctx.globalAlpha = 0.95 * power;
  filament(2.2, "#fff7dc", 4, 2);
  const tip = pointAlong(path, head).point;
  ctx.globalAlpha = 0.9 * power;
  ctx.fillStyle = "#fff2d5";
  ctx.shadowBlur = 18;
  ctx.beginPath();
  ctx.arc(tip.x, tip.y, 3.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}
