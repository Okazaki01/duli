import { useEffect, useRef } from "react";
import "./neuron-scene.css";

export type NeuronSceneNode = {
  id: string;
  kind: "memory" | "project";
  library: string;
  project: string;
  subject: string;
  title: string;
};

export type NeuronSceneEdge = {
  source: string;
  target: string;
  weight: number;
  why: string;
};

type Props = {
  nodes: NeuronSceneNode[];
  edges: NeuronSceneEdge[];
  selected: string | null;
  onSelect: (id: string) => void;
};

type Vector = { x: number; y: number; z: number };
type Point = Vector & {
  node: NeuronSceneNode;
  group: string;
  groupIndex: number;
  target: Vector;
  ring: boolean;
  color: number;
  vx: number;
  vy: number;
  vz: number;
  fx: number;
  fy: number;
  fz: number;
  screenX: number;
  screenY: number;
  screenRadius: number;
  depth: number;
};
type Link = { source: Point; target: Point; weight: number; bucket: number };
type Controls = { zoom: (factor: number) => void; reset: () => void; redraw: () => void };

const TAU = Math.PI * 2;
const COLORS = ["#75d4d1", "#9fc7e3", "#e8bb7c", "#95d3b5", "#c9cedb", "#e3a987", "#a2cdd0"];
const FRAME_BUDGET_MS = 5;

function hash(value: string): number {
  let result = 2166136261;
  for (let index = 0; index < value.length; index++) {
    result = Math.imul(result ^ value.charCodeAt(index), 16777619);
  }
  return result >>> 0;
}

function normal(vector: Vector): Vector {
  const length = Math.hypot(vector.x, vector.y, vector.z) || 1;
  return { x: vector.x / length, y: vector.y / length, z: vector.z / length };
}

function subjectColor(subject: string): number {
  const value = subject.toLowerCase();
  if (/会计|account/.test(value)) return 0;
  if (/审计|audit/.test(value)) return 1;
  if (/财管|财务成本|financial|finance/.test(value)) return 2;
  if (/税法|tax/.test(value)) return 3;
  if (/经济法|economic|\blaw\b/.test(value)) return 4;
  if (/战略|strategy/.test(value)) return 5;
  return 6;
}

function groupKey(node: NeuronSceneNode): string {
  return JSON.stringify([node.library || "未分类", node.project || "未分类"]);
}

function shellTarget(
  node: NeuronSceneNode,
  rank: number,
  count: number,
  groupSubject: string,
  unclassifiedSlot: number,
  unclassifiedCount: number,
): Vector {
  const color = subjectColor(groupSubject);
  const key = groupKey(node);
  const seed = hash(key);
  const subjectAngle = (color % 6) * TAU / 6 - Math.PI / 2;
  const sphereZ = 1 - 2 * (unclassifiedSlot + 0.5) / Math.max(1, unclassifiedCount);
  const sphereRadius = Math.sqrt(Math.max(0, 1 - sphereZ * sphereZ));
  const sphereAngle = unclassifiedSlot * 2.399963229728653;
  const axis = color === 6
    ? { x: Math.cos(sphereAngle) * sphereRadius, y: Math.sin(sphereAngle) * sphereRadius, z: sphereZ }
    : normal({
        x: Math.cos(subjectAngle) * 0.83,
        y: Math.sin(subjectAngle) * 0.83,
        z: color % 2 ? -0.55 : 0.55,
      });
  const tangent = normal({ x: -axis.y, y: axis.x, z: 0 });
  const bitangent = {
    x: axis.y * tangent.z - axis.z * tangent.y,
    y: axis.z * tangent.x - axis.x * tangent.z,
    z: axis.x * tangent.y - axis.y * tangent.x,
  };
  const projectAngle = (seed % 4096) / 4096 * TAU;
  const projectOffset = color === 6 ? 0.03 : 0.15 + ((seed >>> 12) % 100) / 100 * 0.14;
  const nodeAngle = rank * 2.399963229728653 + (seed % 997) / 997 * TAU;
  const nodeOffset = node.kind === "project" ? 0 : 0.31 * Math.sqrt((rank + 0.5) / Math.max(1, count));
  const offsetX = Math.cos(projectAngle) * projectOffset + Math.cos(nodeAngle) * nodeOffset;
  const offsetY = Math.sin(projectAngle) * projectOffset + Math.sin(nodeAngle) * nodeOffset;
  return normal({
    x: axis.x + tangent.x * offsetX + bitangent.x * offsetY,
    y: axis.y + tangent.y * offsetX + bitangent.y * offsetY,
    z: axis.z + tangent.z * offsetX + bitangent.z * offsetY,
  });
}

function ringTarget(node: NeuronSceneNode, rank: number, count: number, slot: number, slots: number): Vector {
  const span = TAU / Math.max(1, slots);
  const offset = node.kind === "project" ? 0 : ((rank + 0.5) / Math.max(1, count) - 0.5) * span * 0.68;
  const angle = (slot + 0.5) * span + offset;
  const seed = hash(node.id);
  const radius = 1.48 + ((seed % 100) / 100 - 0.5) * 0.12;
  return { x: Math.cos(angle) * radius, y: ((seed >>> 8) % 100 / 100 - 0.5) * 0.13, z: Math.sin(angle) * radius };
}

function glowTexture(color: string): HTMLCanvasElement {
  const texture = document.createElement("canvas");
  texture.width = 48;
  texture.height = 48;
  const context = texture.getContext("2d")!;
  const gradient = context.createRadialGradient(24, 24, 0, 24, 24, 24);
  gradient.addColorStop(0, `${color}aa`);
  gradient.addColorStop(0.24, `${color}72`);
  gradient.addColorStop(1, `${color}00`);
  context.fillStyle = gradient;
  context.fillRect(0, 0, 48, 48);
  return texture;
}

function edgeBucket(weight: number): number {
  if (weight >= 3) return 2;
  if (weight >= 2) return 1;
  return 0;
}

// Fixed optical reference behind the graph. This texture never contributes a vertex or a relationship.
function globeTexture() {
  const image = document.createElement("canvas");
  image.width = image.height = 768;
  const ctx = image.getContext("2d")!;
  ctx.translate(384,384);
  const radius=335;
  const atmosphere=ctx.createRadialGradient(0,0,0,0,0,radius*1.08);
  for(const [stop,color] of [[0,"#07162135"],[0.69,"#0c293a44"],[0.89,"#244c5750"],[0.924,"#5b93916a"],[0.936,"#365e653b"],[1,"#19444e00"]] as const)
    atmosphere.addColorStop(stop,color);
  ctx.fillStyle=atmosphere;ctx.fillRect(-384,-384,768,768);
  ctx.save();ctx.rotate(-0.32);ctx.setLineDash([1,7]);ctx.lineWidth=1.35;ctx.strokeStyle="#8ec6be43";
  for(const scale of [0.38,0.73]){ctx.beginPath();ctx.ellipse(0,0,radius*scale,radius,0,0,TAU);ctx.stroke();}
  for(const lat of [-0.52,0,0.52]){ctx.beginPath();ctx.ellipse(0,radius*lat,radius*Math.sqrt(1-lat*lat),radius*0.16,0,0,TAU);ctx.stroke();}
  ctx.restore();
  for(let i=0;i<120;i++){
    if(i%30>21)continue;
    const a=i*TAU/120, major=i%5===0, r=radius*1.075;
    ctx.strokeStyle=major?"#baa28172":"#8eb5bd47";ctx.lineWidth=major?1.7:1;
    ctx.beginPath();ctx.moveTo(r*Math.cos(a),r*Math.sin(a));ctx.lineTo((r+(major?6:3))*Math.cos(a),(r+(major?6:3))*Math.sin(a));ctx.stroke();
  }
  return image;
}

export function NeuronScene({ nodes, edges, selected, onSelect }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const statusRef = useRef<HTMLDivElement>(null);
  const controlsRef = useRef<Controls | null>(null);
  const selectedRef = useRef(selected);
  const onSelectRef = useRef(onSelect);
  selectedRef.current = selected;
  onSelectRef.current = onSelect;

  useEffect(() => {
    const canvas = canvasRef.current;
    const tooltip = tooltipRef.current;
    const status = statusRef.current;
    if (!canvas || !tooltip || !status) return;
    const context = canvas.getContext("2d");
    if (!context) {
      status.textContent = "当前环境无法显示星图，请使用记忆列表查看。";
      return;
    }

    let width = 1;
    let height = 1;
    let yaw = -0.32;
    let pitch = 0.28;
    let zoom = 1;
    let hovered: Point | null = null;
    let animation = 0;
    let disposed = false;
    let needsDraw = true;
    let lastPaint = 0;
    let phase: "count" | "points" | "edges" | "forces" | "move" | "done" = nodes.length ? "count" : "done";
    let cursor = 0;
    let round = 0;
    const rounds = nodes.length > 5000 ? 6 : nodes.length > 1000 ? 12 : 24;
    const counts = new Map<string, number>();
    const groups = new Map<string, NeuronSceneNode[]>();
    const subjectCounts = new Map<string, Map<string, number>>();
    const groupSubject = new Map<string, string>();
    const groupPoints = new Map<string, Point[]>();
    const pointById = new Map<string, Point>();
    const points: Point[] = [];
    const links: Link[] = [];
    const buckets: Link[][] = [[], [], []];
    const neighbors = new Map<string, Link[]>();
    const hitCells = new Map<string, Point[]>();
    const textures = COLORS.map(glowTexture);
    const projectTexture=glowTexture("#f2c28c"), globe=globeTexture();
    let largestLibrary = 0;
    let ringSlots = new Map<string, number>();
    let unclassifiedSlots = new Map<string, number>();

    const schedule = () => {
      if (!animation && !disposed) animation = requestAnimationFrame(frame);
    };

    const resize = () => {
      const bounds = canvas.getBoundingClientRect();
      width = Math.max(1, Math.round(bounds.width));
      height = Math.max(1, Math.round(bounds.height));
      // One backing pixel per CSS pixel keeps dense graphs responsive on high-DPI displays.
      canvas.width = width;
      canvas.height = height;
      needsDraw = true;
      schedule();
    };

    const showTooltip = (point: Point | null) => {
      if (!point) {
        tooltip.hidden = true;
        return;
      }
      tooltip.textContent = point.node.title || (point.node.kind === "project" ? "未命名项目" : "未命名记忆");
      tooltip.style.left = `${Math.max(8, Math.min(width - 180, point.screenX + 14))}px`;
      tooltip.style.top = `${Math.max(8, Math.min(height - 50, point.screenY - 16))}px`;
      tooltip.hidden = false;
    };

    const draw = () => {
      context.clearRect(0, 0, width, height);
      hitCells.clear();
      if (!points.length) return;

      const sinYaw = Math.sin(yaw);
      const cosYaw = Math.cos(yaw);
      const sinPitch = Math.sin(pitch);
      const cosPitch = Math.cos(pitch);
      const base = Math.min(width, height) * (counts.size>1 ? 0.295 : 0.335) * zoom;
      const globeSize=base*768/335;
      context.drawImage(globe,(width-globeSize)/2,(height-globeSize)/2,globeSize,globeSize);
      const activeId = hovered?.node.id ?? selectedRef.current;
      const activeLinks = activeId ? neighbors.get(activeId) ?? [] : [];
      const connected = new Set<string>();
      if (activeId) {
        connected.add(activeId);
        for (const link of activeLinks) {
          connected.add(link.source.node.id);
          connected.add(link.target.node.id);
        }
      }
      const depthBuckets: Point[][] = [[], [], [], [], [], []];

      for (const point of points) {
        const rotatedX = point.x * cosYaw - point.z * sinYaw;
        const rotatedZ = point.x * sinYaw + point.z * cosYaw;
        const rotatedY = point.y * cosPitch - rotatedZ * sinPitch;
        const depth = point.y * sinPitch + rotatedZ * cosPitch;
        const perspective = 3.6 / (3.6 - depth * 0.35);
        point.screenX = width / 2 + rotatedX * base * perspective;
        point.screenY = height / 2 + rotatedY * base * perspective;
        point.depth = depth;
        point.screenRadius = (point.node.kind === "project" ? 4.8 : 3.1) * Math.max(0.7, Math.min(1.5, perspective * Math.sqrt(zoom)));
        depthBuckets[Math.max(0, Math.min(5, Math.floor((depth + 1.8) / 3.6 * 6)))].push(point);
        const cell = `${Math.floor(point.screenX / 32)}:${Math.floor(point.screenY / 32)}`;
        const occupants = hitCells.get(cell) ?? [];
        occupants.push(point);
        hitCells.set(cell, occupants);
      }

      const lines = [0.4, 0.7, 1.05];
      for (let bucket = 0; bucket < buckets.length; bucket++) {
        context.beginPath();
        for (const link of buckets[bucket]) {
          context.moveTo(link.source.screenX, link.source.screenY);
          context.lineTo(link.target.screenX, link.target.screenY);
        }
        context.lineWidth = lines[bucket];
        context.strokeStyle = `rgba(112, 192, 201, ${activeId ? 0.07 : 0.14 + bucket * 0.055})`;
        context.stroke();
      }
      if (activeLinks.length) {
        context.beginPath();
        for (const link of activeLinks) {
          context.moveTo(link.source.screenX, link.source.screenY);
          context.lineTo(link.target.screenX, link.target.screenY);
        }
        context.lineWidth = 1.65;
        context.strokeStyle = "rgba(169, 238, 235, 0.88)";
        context.stroke();
      }

      for (const depthBucket of depthBuckets) {
        for (const point of depthBucket) {
          const active = point.node.id === activeId;
          const related = !activeId || connected.has(point.node.id);
          const radius = point.screenRadius * (active ? 1.45 : 1);
          const opacity = related ? Math.max(0.45, Math.min(1, 0.76 + point.depth * 0.11)) : 0.22;
          if (points.length < 3000 || active || point.node.kind === "project") {
            const glowSize = radius * (active ? 7 : 5);
            context.globalAlpha = opacity * (active ? 0.95 : 0.65);
            context.drawImage(point.node.kind==="project"?projectTexture:textures[point.color], point.screenX - glowSize / 2, point.screenY - glowSize / 2, glowSize, glowSize);
          }
          context.globalAlpha = opacity;
          context.fillStyle = point.node.kind==="project"?"#e8bc8b":COLORS[point.color];
          context.beginPath();
          if (point.node.kind === "project") {
            context.moveTo(point.screenX, point.screenY - radius);
            context.lineTo(point.screenX + radius, point.screenY);
            context.lineTo(point.screenX, point.screenY + radius);
            context.lineTo(point.screenX - radius, point.screenY);
            context.closePath();
          } else {
            context.arc(point.screenX, point.screenY, radius, 0, TAU);
          }
          context.fill();
          if(active || point.node.kind==="project"){
            context.strokeStyle=active?"#d6fff2":"#d4b48b";context.lineWidth=active?1.55:0.9;
            for(let j=0;j<4;j++){
              context.beginPath();context.arc(point.screenX,point.screenY,radius+(active?5:2.5),j*TAU/4+0.18,j*TAU/4+0.8);context.stroke();
            }
          }
          context.fillStyle = "#f4ffff";
          context.beginPath();
          context.arc(point.screenX, point.screenY, Math.max(0.8, radius * 0.3), 0, TAU);
          context.fill();
        }
      }
      context.globalAlpha = 1;
      if (hovered) showTooltip(hovered);
    };

    const doWork = () => {
      const started = performance.now();
      while (phase !== "done" && performance.now() - started < FRAME_BUDGET_MS) {
        if (phase === "count") {
          if (cursor < nodes.length) {
            const node = nodes[cursor++];
            const library = node.library || "未分类";
            if (node.kind === "memory") {
              const count = (counts.get(library) ?? 0) + 1;
              counts.set(library, count);
              largestLibrary = Math.max(largestLibrary, count);
            }
            const key = groupKey(node);
            const group = groups.get(key) ?? [];
            group.push(node);
            groups.set(key, group);
            if (node.kind === "memory" && node.subject && node.subject !== "未分类") {
              const subjects = subjectCounts.get(key) ?? new Map<string, number>();
              const count = (subjects.get(node.subject) ?? 0) + 1;
              subjects.set(node.subject, count);
              subjectCounts.set(key, subjects);
              const previous = groupSubject.get(key);
              if (!previous || count > (subjects.get(previous) ?? 0)) groupSubject.set(key, node.subject);
            }
          } else {
            const ringGroups = [...groups.keys()].filter(key => {
              const library = JSON.parse(key)[0] as string;
              const count = counts.get(library) ?? 0;
              return count < 200 && count < largestLibrary;
            }).sort();
            ringSlots = new Map(ringGroups.map((key, index) => [key, index]));
            const unclassifiedGroups = [...groups.keys()].filter(key =>
              !ringSlots.has(key) && subjectColor(groupSubject.get(key) ?? "") === 6,
            ).sort();
            unclassifiedSlots = new Map(unclassifiedGroups.map((key, index) => [key, index]));
            cursor = 0;
            phase = "points";
          }
        } else if (phase === "points") {
          if (cursor < nodes.length) {
            const node = nodes[cursor++];
            const key = groupKey(node);
            const group = groups.get(key)!;
            const members = groupPoints.get(key) ?? [];
            const ring = ringSlots.has(key);
            const target = ring
              ? ringTarget(node, members.length, group.length, ringSlots.get(key)!, ringSlots.size)
              : shellTarget(node, members.length, group.length, groupSubject.get(key) ?? "",
                  unclassifiedSlots.get(key) ?? 0, unclassifiedSlots.size);
            const point: Point = {
              node, group: key, groupIndex: members.length, target, ring, color: subjectColor(node.subject || ""),
              x: target.x, y: target.y, z: target.z,
              vx: 0, vy: 0, vz: 0, fx: 0, fy: 0, fz: 0,
              screenX: 0, screenY: 0, screenRadius: 0, depth: 0,
            };
            members.push(point);
            groupPoints.set(key, members);
            pointById.set(node.id, point);
            points.push(point);
          } else {
            cursor = 0;
            phase = "edges";
          }
        } else if (phase === "edges") {
          if (cursor < edges.length) {
            const edge = edges[cursor++];
            const source = pointById.get(edge.source);
            const target = pointById.get(edge.target);
            if (source && target && source !== target) {
              const weight = Number.isFinite(edge.weight) ? edge.weight : 1;
              const link = { source, target, weight, bucket: edgeBucket(weight) };
              links.push(link);
              buckets[link.bucket].push(link);
              for (const point of [source, target]) {
                const attached = neighbors.get(point.node.id) ?? [];
                attached.push(link);
                neighbors.set(point.node.id, attached);
              }
            }
          } else {
            cursor = 0;
            phase = "forces";
          }
        } else if (phase === "forces") {
          if (cursor < links.length) {
            const link = links[cursor++];
            const dx = link.target.x - link.source.x;
            const dy = link.target.y - link.source.y;
            const dz = link.target.z - link.source.z;
            const distance = Math.max(0.001, Math.hypot(dx, dy, dz));
            const ideal = link.source.group === link.target.group ? 0.22 : 1.1;
            const strength = (distance - ideal) / distance * 0.0025 * Math.max(0.5, Math.min(3, link.weight));
            link.source.fx += dx * strength;
            link.source.fy += dy * strength;
            link.source.fz += dz * strength;
            link.target.fx -= dx * strength;
            link.target.fy -= dy * strength;
            link.target.fz -= dz * strength;
          } else {
            cursor = 0;
            phase = "move";
          }
        } else if (phase === "move") {
          if (cursor < points.length) {
            const point = points[cursor++];
            const members = groupPoints.get(point.group)!;
            // A bounded sample prevents dense projects from becoming quadratic to lay out.
            for (const offset of [1, 7, 19]) {
              if (members.length <= 1) break;
              const other = members[(point.groupIndex + offset) % members.length];
              if (other === point) continue;
              const dx = point.x - other.x;
              const dy = point.y - other.y;
              const dz = point.z - other.z;
              const distance = Math.max(0.005, Math.hypot(dx, dy, dz));
              if (distance < 0.19) {
                const force = (0.19 - distance) / distance * 0.012;
                point.fx += dx * force;
                point.fy += dy * force;
                point.fz += dz * force;
              }
            }
            point.vx = (point.vx + point.fx + (point.target.x - point.x) * 0.025) * 0.72;
            point.vy = (point.vy + point.fy + (point.target.y - point.y) * 0.025) * 0.72;
            point.vz = (point.vz + point.fz + (point.target.z - point.z) * 0.025) * 0.72;
            point.x += point.vx;
            point.y += point.vy;
            point.z += point.vz;
            point.fx = point.fy = point.fz = 0;
            if (point.ring) {
              const radius = Math.hypot(point.x, point.z) || 1;
              point.x *= 1.48 / radius;
              point.z *= 1.48 / radius;
              point.y = Math.max(-0.16, Math.min(0.16, point.y));
            } else {
              const radius = Math.hypot(point.x, point.y, point.z) || 1;
              point.x /= radius;
              point.y /= radius;
              point.z /= radius;
            }
          } else {
            cursor = 0;
            round++;
            phase = round >= rounds ? "done" : "forces";
          }
        }
      }
      const message = phase === "done" ? ""
        : phase === "count" || phase === "points" || phase === "edges" ? "正在整理星图…"
        : "正在排列记忆…";
      if (status.textContent !== message) status.textContent = message;
      needsDraw = true;
    };

    function frame(now: number) {
      animation = 0;
      if (phase !== "done") doWork();
      if (needsDraw && (phase === "done" || now - lastPaint >= 80)) {
        draw();
        lastPaint = now;
        needsDraw = false;
      }
      if (phase !== "done" || needsDraw) schedule();
    }

    const hit = (event: PointerEvent): Point | null => {
      const bounds = canvas.getBoundingClientRect();
      const x = event.clientX - bounds.left;
      const y = event.clientY - bounds.top;
      const cellX = Math.floor(x / 32);
      const cellY = Math.floor(y / 32);
      let best: Point | null = null;
      let bestDistance = Infinity;
      for (let offsetX = -1; offsetX <= 1; offsetX++) {
        for (let offsetY = -1; offsetY <= 1; offsetY++) {
          const candidates = hitCells.get(`${cellX + offsetX}:${cellY + offsetY}`) ?? [];
          for (const point of candidates) {
            const distance = Math.hypot(x - point.screenX, y - point.screenY);
            if (distance <= Math.max(8, point.screenRadius + 5) && (distance < bestDistance || (distance === bestDistance && point.depth > (best?.depth ?? -Infinity)))) {
              best = point;
              bestDistance = distance;
            }
          }
        }
      }
      return best;
    };

    let pointer: { id: number; x: number; y: number; startX: number; startY: number; moved: boolean } | null = null;
    const pointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      pointer = {
        id: event.pointerId, x: event.clientX, y: event.clientY,
        startX: event.clientX, startY: event.clientY, moved: false,
      };
      canvas.setPointerCapture(event.pointerId);
    };
    const pointerMove = (event: PointerEvent) => {
      if (pointer && pointer.id === event.pointerId) {
        const dx = event.clientX - pointer.x;
        const dy = event.clientY - pointer.y;
        if (Math.hypot(event.clientX - pointer.startX, event.clientY - pointer.startY) > 4) pointer.moved = true;
        pointer.x = event.clientX;
        pointer.y = event.clientY;
        if (pointer.moved) {
          yaw += dx * 0.007;
          pitch = Math.max(-1.4, Math.min(1.4, pitch + dy * 0.007));
          hovered = null;
          showTooltip(null);
          needsDraw = true;
          schedule();
        }
        return;
      }
      const point = hit(event);
      if (point !== hovered) {
        hovered = point;
        canvas.style.cursor = point ? "pointer" : "grab";
        showTooltip(point);
        needsDraw = true;
        schedule();
      }
    };
    const pointerUp = (event: PointerEvent) => {
      if (!pointer || pointer.id !== event.pointerId) return;
      const clicked = !pointer.moved ? hit(event) : null;
      pointer = null;
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
      if (clicked) onSelectRef.current(clicked.node.id);
    };
    const pointerLeave = () => {
      if (pointer) return;
      hovered = null;
      showTooltip(null);
      needsDraw = true;
      schedule();
    };
    const pointerCancel = () => { pointer = null; pointerLeave(); };
    const changeZoom = (factor: number) => {
      zoom = Math.max(0.55, Math.min(2.6, zoom * factor));
      needsDraw = true;
      schedule();
    };
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      changeZoom(event.deltaY < 0 ? 1.1 : 1 / 1.1);
    };
    const keyDown = (event: KeyboardEvent) => {
      if (event.key === "ArrowLeft") yaw -= 0.13;
      else if (event.key === "ArrowRight") yaw += 0.13;
      else if (event.key === "ArrowUp") pitch = Math.max(-1.4, pitch - 0.13);
      else if (event.key === "ArrowDown") pitch = Math.min(1.4, pitch + 0.13);
      else if (event.key === "+" || event.key === "=") { event.preventDefault(); changeZoom(1.15); return; }
      else if (event.key === "-") { event.preventDefault(); changeZoom(1 / 1.15); return; }
      else return;
      event.preventDefault();
      needsDraw = true;
      schedule();
    };
    canvas.addEventListener("pointerdown", pointerDown);
    canvas.addEventListener("pointermove", pointerMove);
    canvas.addEventListener("pointerup", pointerUp);
    canvas.addEventListener("pointercancel", pointerCancel);
    canvas.addEventListener("pointerleave", pointerLeave);
    canvas.addEventListener("wheel", wheel, { passive: false });
    canvas.addEventListener("keydown", keyDown);
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    controlsRef.current = {
      zoom: changeZoom,
      reset: () => { yaw = -0.32; pitch = 0.28; zoom = 1; needsDraw = true; schedule(); },
      redraw: () => { needsDraw = true; schedule(); },
    };
    resize();
    return () => {
      disposed = true;
      cancelAnimationFrame(animation);
      observer.disconnect();
      controlsRef.current = null;
      canvas.removeEventListener("pointerdown", pointerDown);
      canvas.removeEventListener("pointermove", pointerMove);
      canvas.removeEventListener("pointerup", pointerUp);
      canvas.removeEventListener("pointercancel", pointerCancel);
      canvas.removeEventListener("pointerleave", pointerLeave);
      canvas.removeEventListener("wheel", wheel);
      canvas.removeEventListener("keydown", keyDown);
    };
  }, [nodes, edges]);

  useEffect(() => controlsRef.current?.redraw(), [selected]);

  return (
    <div className="neuron-scene">
      <canvas
        ref={canvasRef}
        className="neuron-scene-canvas"
        tabIndex={0}
        aria-label="记忆星图，拖动或使用方向键旋转，滚轮或加减键缩放，点击星点查看记忆"
      />
      <div className="neuron-scene-tooltip" ref={tooltipRef} hidden />
      {nodes.length === 0 && (
        <div className="neuron-scene-empty">
          <strong>还没有可显示的记忆</strong>
          <span>有记忆后，这里会显示它们之间的真实连接。</span>
        </div>
      )}
      <div className="neuron-scene-status" ref={statusRef} role="status" />
      <div className="neuron-scene-guide">拖动旋转 · 滚轮缩放 · 点击查看</div>
      <div className="neuron-scene-controls" aria-label="星图视角控制">
        <button type="button" aria-label="缩小星图" onClick={() => controlsRef.current?.zoom(1 / 1.2)}>−</button>
        <button type="button" aria-label="放大星图" onClick={() => controlsRef.current?.zoom(1.2)}>＋</button>
        <button type="button" onClick={() => controlsRef.current?.reset()}>重置视角</button>
      </div>
    </div>
  );
}
