import { useLayoutEffect, useRef } from "react";
import { useMotionEnabled } from "./motion";
import { menuSurges } from "./menu-surge";
import {
  connectWires,
  lengthOf,
  pathData,
  routeBranches,
  tidy,
  type Point,
  type Box,
  type Branch,
  type Socket,
} from "./circuit-geometry";

const regions: Record<string, string[]> = {
  home: [
    ".resume-brief",
    ".subject-map",
    ".schedule-board",
    ".home-band > button",
    ".mastery-deck",
  ],
  study: [".lc-chapters", ".lc-reading-page", ".lc-reading-tools"],
  learn: [".lesson-article", ".lesson-side"],
  practice: [
    ".lc-practice-index",
    ".lc-answer-workspace",
    ".lc-practice-context",
  ],
  review: [".lc-list", ".lc-panel"],
  plan: [".lc-plan-layout > .panel", ".lc-task-list"],
  analytics: [".lc-metrics", ".lc-table-wrap", ".lc-history-list"],
  library: [".note-index", ".manuscript"],
  mentor: [".at-grid > section", ".at-preview-section", ".at-history"],
  "case-sim": [".casesim-header", ".casesim-panel", ".casesim-hud"],
  friends: [".friends-hero", ".friends-search-box", ".friends-grid"],
  wiki: [".wiki-sidebar", ".wiki-main"],
  "agent-presets": [".ap-list", ".ap-editor", ".panel"],
  "teacher-config": [".teacher-directory", ".teacher-editor"],
  harness: [
    ".hc-sidebar",
    ".hc-top",
    ".hc-tabs-row",
    '.hc-main > [role="tabpanel"]:not([hidden])',
    ".hc-compose-area",
  ],
  workflows: [".flows-library", ".flows-main", ".flows-canvas", ".flows-inspector"],
  assets: [".ac-scopes", ".ac-list", ".ac-detail"],
  extensions: [".ext-sidebar", ".ext-main"],
  models: [".mc-directory", ".mc-supplier-detail"],
  tasks: [".tc-create", ".tc-list-panel", ".tc-detail"],
  diagnostics: [".dc-alerts", ".dc-section"],
  "developer-bridge": [".db-side", ".db-preview", ".db-history-item"],
  "local-tools": [".lt-panel"],
  "annual-content": [".p2-catalog", ".p2-reading"],
  workforce: [".wf-agents", ".wf-list-panel", ".wf-detail"],
  "learning-bridge": [".lb-section"],
  governance: [".gc-panel"],
  account: [
    ".account-connection",
    ".account-status",
    ".account-tabs",
    ".account-summary",
  ],
  release: [
    ".release-current",
    ".release-updates",
    ".release-backup",
    ".release-support",
  ],
  roadmap: [".roadmap-card"],
};
const clamp = (v: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, v));
const reversed = (points: Point[]) => points.slice().reverse();
function boxOf(el: Element): Box {
  const r = el.getBoundingClientRect();
  return {
    left: Math.round(r.left),
    right: Math.round(r.right),
    top: Math.round(r.top),
    bottom: Math.round(r.bottom),
  };
}
function stroke(
  ctx: CanvasRenderingContext2D,
  lines: Point[][],
  color: string,
  width: number,
) {
  const paths = new Path2D();
  for (const line of lines) {
    const d = pathData(line);
    if (d) paths.addPath(new Path2D(d));
  }
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.stroke(paths);
}
type Contact = { el: HTMLElement; point: Point; lead: Point[] };
type Outlet = { rim: Point[]; branch: Branch };
type Layout = {
  width: number;
  height: number;
  route: string;
  targets: Map<string, HTMLElement>;
  branches: Branch[];
  menu: Contact[];
  header: Contact[];
  railX: number;
  railTop: Point;
  left: Point;
  right: Point;
  headRight: Point;
  feedBus: Point[];
  headerBus: Point[];
  optic: Point[];
  outlets: Outlet[];
  geometryKey: string;
  drawer: boolean;
};
type Lamp = {
  threshold: number;
  node: HTMLSpanElement;
  animation: Animation;
  kind: "baseload" | "charge" | "click";
};

function measure(root: HTMLElement, previous: Layout | null): Layout | null {
  const main = document.querySelector<HTMLElement>("main[data-route]"),
    topbar = document.querySelector<HTMLElement>(
      main?.dataset.route === "harness" ? ".hc-top" : ".topbar",
    );
  if (!main || !topbar) return null;
  const route = main.dataset.route ?? "home",
    width = root.clientWidth,
    height = root.clientHeight;
  if (width < 50 || height < 60) return null;
  const nav =
    document.querySelector<HTMLElement>(".sidebar.nav-open") ??
    document.querySelector<HTMLElement>(".instrument-rail");
  const navBox = nav ? boxOf(nav) : null;
  const hasRail = !!navBox && navBox.right > 20 && navBox.left <= 1;
  const drawer = !!nav?.classList.contains("nav-open") && hasRail;
  const fullCanvas = main.querySelector(".flows-layout.immersive, :fullscreen");
  const railX = hasRail && !fullCanvas ? navBox!.right - 3 : 4;
  const top = fullCanvas ? 3 : clamp(boxOf(topbar).bottom - 3, 3, height - 15);
  const railTop: Point = [railX, top],
    headRight: Point = [width - 7, top];
  const headerBus: Point[] = [railTop, headRight];
  const menu: Contact[] = [];
  if (nav && hasRail && !fullCanvas) {
    const buttons = nav.querySelectorAll<HTMLElement>(
      drawer ? "nav button,.brand" : ":scope > button",
    );
    for (const el of buttons) {
      const r = boxOf(el);
      if (r.bottom < 0 || r.top >= height || r.right <= 0) continue;
      const y = clamp(Math.round((r.top + r.bottom) / 2), 4, height - 5);
      const point: Point = [Math.min(r.right - 6, railX - 5), y];
      menu.push({ el, point, lead: [point, [railX, y], railTop] });
    }
  }
  const header: Contact[] = [];
  if (!fullCanvas)
    for (const el of topbar.querySelectorAll<HTMLElement>(
      ".duli-brand,.mobile-toggle,.motion-control,.global-search-trigger,.context-pill",
    )) {
      const r = boxOf(el);
      if (r.right - r.left < 5 || (r.left < railX && drawer)) continue;
      const point: Point = [
        Math.round((r.left + r.right) / 2),
        Math.min(r.bottom + 1, top - 4),
      ];
      header.push({ el, point, lead: [point, [point[0], top], railTop] });
    }
  const context = document.querySelector(".context-bar");
  const ceiling = fullCanvas
    ? 5
    : Math.round(
        Math.max(top + 6, context ? boxOf(context).bottom + 2 : top + 6),
      );
  const bounds: Box = {
    left: hasRail && !fullCanvas ? navBox!.right + 1 : 2,
    right: width - 3,
    top: clamp(ceiling, 5, height - 13),
    bottom: height - 3,
  };
  const targets = new Map<string, HTMLElement>(),
    sockets: Socket[] = [],
    obstacles: Box[] = [];
  let optic: Point[] = [];
  const outletsToRoute: { socket: Socket; rim: Point[] }[] = [];
  const groups = regions[route] ?? [".directory-grid > button"];
  if (!drawer)
    for (const selector of groups) {
      const elements = main.querySelectorAll<HTMLElement>(selector);
      elements.forEach((el, order) => {
        if (
          sockets.length >= 14 ||
          el.closest('[hidden], [role="dialog"], .modal-backdrop')
        )
          return;
        const r = boxOf(el);
        if (
          r.right - r.left < 8 ||
          r.bottom - r.top < 8 ||
          r.right < bounds.left ||
          r.left > bounds.right ||
          r.bottom < bounds.top + 4 ||
          r.top > bounds.bottom - 4
        )
          return;
        const id =
          selector
            .replace(/^\.page > /, "")
            .replace(/\./g, "")
            .replace(/[^\w-]+/g, "-") +
          "-" +
          order;
        targets.set(id, el);
        el.dataset.circuitZone = id;
        obstacles.push(r);
        const atX = clamp(
          r.left + Math.round(Math.min(51, (r.right - r.left) * 0.16)),
          bounds.left + 2,
          bounds.right - 2,
        );
        const atY = clamp(
          r.top + Math.round(Math.min(37, (r.bottom - r.top) * 0.3)),
          bounds.top + 2,
          bounds.bottom - 2,
        );
        const contacts: Point[] = [
          [atX, r.top],
          [r.left, atY],
          [atX, r.bottom],
          [r.right, atY],
        ];
        if (el.matches(".directory-grid > button"))
          contacts.unshift([
            r.left,
            clamp(
              Math.round((r.top + r.bottom) / 2),
              bounds.top + 2,
              bounds.bottom - 2,
            ),
          ]);
        if (selector === ".subject-map") {
          const plot = el.querySelector(".subject-plot");
          if (plot) {
            const p = boxOf(plot),
              cy = Math.round((p.top + p.bottom) / 2),
              rim = Math.round(p.left + (p.right - p.left) * 0.05);
            if (
              cy >= bounds.top + 5 &&
              cy <= bounds.bottom - 5 &&
              rim > r.left + 3
            ) {
              contacts.unshift([r.left, cy]);
              optic = [
                [rim, cy],
                [r.left, cy],
              ];
              const aux = (name: string, wire: Point[]) => {
                const port = wire.at(-1)!;
                if (
                  port[0] >= bounds.left &&
                  port[0] <= bounds.right &&
                  port[1] >= bounds.top &&
                  port[1] <= bounds.bottom
                )
                  outletsToRoute.push({
                    socket: { id: "optic:" + name, box: r, contacts: [port] },
                    rim: wire,
                  });
              };
              const cx = Math.round((p.left + p.right) / 2),
                radius = (p.right - p.left) * 0.446;
              aux("east", [
                [p.right - (rim - p.left), cy],
                [r.right - 22, cy],
                [r.right - 12, cy - 10],
                [r.right, cy - 10],
              ]);
              // Fan paired rails from the shoulders of the package through its open drive area.
              // Narrow layouts retain the four main pins without crowding the controls.
              for (const side of [-1, 1])
                for (const lane of [-1, 1]) {
                  const x0 = Math.round(cx + side * radius * Math.cos(0.21)),
                    y0 = Math.round(cy + lane * radius * Math.sin(0.21));
                  const x1 = side < 0 ? r.left : r.right,
                    room = (x1 - x0) * side;
                  if (room < 49) continue;
                  const bend = Math.min(17, Math.round(room * 0.18)),
                    x2 = x0 + side * Math.round(room * 0.45);
                  const y1 = y0 + lane * bend;
                  aux(`bank-${side}-${lane}`, [
                    [x0, y0],
                    [x0 + side * 9, y0],
                    [x0 + side * (9 + bend), y1],
                    [x2, y1],
                    [x1 - side * (10 + bend), y1],
                    [x1 - side * 10, y1 + lane * bend],
                    [x1, y1 + lane * bend],
                  ]);
                }
              // Top and bottom contacts pass only through a free slot in each caption strip.
              for (const [name, sign, selector] of [
                ["north", -1, ".map-header"],
                ["south", 1, ".map-foot"],
              ] as const) {
                const strip = el.querySelector(selector);
                const labels = strip
                  ? Array.from(strip.children).map(boxOf)
                  : [];
                const x = [cx + 25, cx - 25, cx + 7, cx - 7].find(
                  (x) =>
                    x > r.left + 12 &&
                    x < r.right - 12 &&
                    labels.every((b) => x < b.left - 5 || x > b.right + 5),
                );
                if (x === undefined) continue;
                const sy = Math.round(cy + sign * radius),
                  ey = sign < 0 ? r.top : r.bottom,
                  gap = Math.abs(sy - ey);
                if (gap < 14) continue;
                const elbow = Math.min(
                  10,
                  Math.abs(x - cx),
                  Math.round(gap / 3),
                );
                aux(name, [
                  [cx, sy],
                  [cx, sy + sign * elbow],
                  [x, sy + sign * (elbow + Math.abs(cx - x))],
                  [x, ey],
                ]);
              }
            }
          }
        }
        sockets.push({
          id,
          box: r,
          contacts: contacts.filter(
            ([x, y]) =>
              x >= bounds.left &&
              x <= bounds.right &&
              y >= bounds.top &&
              y <= bounds.bottom &&
              x >= r.left &&
              x <= r.right &&
              y >= r.top &&
              y <= r.bottom,
          ),
        });
      });
    }
  const title = main.querySelector(".overview-heading,.page-heading");
  if (title) obstacles.push(boxOf(title));
  const topZone = Math.min(
    ...sockets.map((socket) => socket.box.top),
    height - 12,
  );
  const y = clamp(topZone - 10, bounds.top, bounds.bottom - 2);
  // Keep the two spines in the exterior rails even when a narrow layout stacks panels.
  const margin =
    Math.min(...sockets.map((s) => s.box.left), bounds.left + 17) - bounds.left;
  const left: Point = [
      Math.min(bounds.left + clamp(margin - 5, 0, 12), bounds.right),
      y,
    ],
    right: Point = [Math.max(bounds.left, bounds.right - 4), y];
  const feedBus: Point[] = tidy([railTop, [left[0], top], left]);
  const geometryKey = JSON.stringify([
    route,
    bounds,
    left,
    right,
    sockets,
    outletsToRoute,
    obstacles,
  ]);
  let branches: Branch[], outlets: Outlet[];
  if (previous?.geometryKey === geometryKey) {
    branches = previous.branches;
    outlets = previous.outlets;
  } else {
    const routes = drawer
      ? []
      : routeBranches(
          bounds,
          left,
          right,
          [...sockets, ...outletsToRoute.map((v) => v.socket)],
          obstacles,
        );
    outlets = outletsToRoute.flatMap((v) => {
      const branch = routes.find((b) => b.id === v.socket.id);
      return branch ? [{ rim: v.rim, branch }] : [];
    });
    branches = routes.filter((b) => !b.id.startsWith("optic:"));
  }
  const dial = branches.find((b) => b.id.startsWith("subject-map"));
  if (
    !dial ||
    !optic.length ||
    dial.port[1] !== optic[1][1] ||
    dial.port[0] !== optic[1][0]
  )
    optic = [];
  return {
    route,
    width,
    height,
    targets,
    branches,
    menu,
    header,
    railX,
    railTop,
    left,
    right,
    headRight,
    feedBus,
    headerBus,
    optic,
    outlets,
    geometryKey,
    drawer,
  };
}

function powerPath(board: Layout, branch: Branch): Point[] {
  const cpu = board.branches.find((b) => b.id.startsWith("subject-map"));
  if (!cpu || !board.optic.length) return [];
  if (cpu.id === branch.id) return board.optic;
  const inputs = [{ rim: board.optic, branch: cpu }, ...board.outlets];
  let best: Point[] = [],
    length = Infinity;
  for (const outlet of inputs) {
    for (const [up, down] of [
      [reversed(outlet.branch.feed), branch.feed],
      [outlet.branch.drain, reversed(branch.drain)],
    ]) {
      const path = tidy([...outlet.rim, ...connectWires(up, down)]),
        size = lengthOf(path);
      if (size < length) {
        length = size;
        best = path;
      }
    }
  }
  return best;
}

function etch(
  canvas: HTMLCanvasElement,
  board: Layout,
  active?: Point[],
  charged = false,
) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const scale = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.round(board.width * scale),
    h = Math.round(board.height * scale);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.clearRect(0, 0, board.width, board.height);
  const rightBus: Point[] = [
    board.headRight,
    [board.right[0], board.headRight[1]],
    board.right,
  ];
  const feeds = [
    board.feedBus,
    board.headerBus,
    ...board.menu.map((v) => v.lead),
    ...board.header.map((v) => v.lead),
    ...board.branches.map((b) => b.feed),
    board.optic,
    ...board.outlets.map((v) => v.branch.feed),
  ];
  const returns = [
    rightBus,
    ...board.outlets.flatMap((v) => [v.rim, v.branch.drain]),
    ...board.branches.map((b) => b.drain),
  ];
  if (charged) {
    ctx.shadowBlur = 5;
    ctx.shadowColor = "#ff9b5d";
    stroke(ctx, feeds, "rgba(255,173,113,.87)", 1.65);
    ctx.shadowColor = "#87d2dc";
    stroke(ctx, returns, "rgba(144,226,234,.78)", 1.45);
    ctx.shadowBlur = 0;
    return;
  }
  stroke(ctx, [...feeds, ...returns], "rgba(3,6,10,.90)", 4.5);
  ctx.save();
  ctx.translate(-2, 2);
  stroke(ctx, feeds, "rgba(174,145,121,.36)", 0.75);
  ctx.restore();
  stroke(ctx, returns, "rgba(139,201,210,.53)", 1.2);
  stroke(ctx, feeds, "rgba(231,155,111,.69)", 1.35);
  // Separate paired rails and ceramic contacts make the processor outlets legible.
  for (const [index, wire] of [
    board.optic,
    ...board.outlets.map((o) => o.rim),
  ].entries()) {
    if (wire.length < 2) continue;
    const [a, b] = wire,
      dx = b[0] - a[0],
      dy = b[1] - a[1],
      distance = Math.hypot(dx, dy);
    if (distance < 11) continue;
    const ux = dx / distance,
      uy = dy / distance;
    for (const side of [-1, 1]) {
      const n: Point = [-uy * side * 3.8, ux * side * 3.8];
      const p: Point = [a[0] + ux * 3 + n[0] * 1.9, a[1] + uy * 3 + n[1] * 1.9];
      const run = Math.min(distance - 2, 30);
      const short: Point[] = [
        p,
        [p[0] + ux * 6, p[1] + uy * 6],
        [a[0] + ux * 13 + n[0], a[1] + uy * 13 + n[1]],
        [a[0] + ux * run + n[0], a[1] + uy * run + n[1]],
      ];
      stroke(ctx, [short], index % 2 ? "#85a8ae" : "#bf8b6b", 1.05);
      ctx.fillStyle = index % 2 ? "#9ec4c9" : "#e9ae83";
      ctx.fillRect(p[0] - 1.5, p[1] - 1.5, 3, 3);
    }
  }
  if (active) stroke(ctx, [active], "rgba(255,178,125,.68)", 1.5);
  const terminals = [
    ...board.branches.map((b) => b.port),
    ...board.menu.map((v) => v.point),
    ...board.header.map((v) => v.point),
    ...board.optic.slice(0, 1),
    ...board.outlets.flatMap((v) => [v.rim[0], v.branch.port]),
  ];
  for (const [x, y] of terminals) {
    ctx.fillStyle = "#10151b";
    ctx.strokeStyle = "#b28e76";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(x, y, 2.65, 0, 2 * Math.PI);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#ffd2a6";
    ctx.fillRect(x - 0.72, y - 0.72, 1.44, 1.44);
  }
}

function controller(
  root: HTMLDivElement,
  canvas: HTMLCanvasElement,
  power: HTMLCanvasElement,
  particles: HTMLDivElement,
) {
  let board: Layout | null = null,
    signature = "",
    moving = false,
    energy = 0,
    lastZone = "",
    arrival: HTMLElement | null = null;
  let frame = 0,
    arriveTimer = 0,
    clickFrame = 0,
    disposed = false;
  let pending: { el: Element; nav?: HTMLElement; route: string } | null = null;
  let flight: {
    id: string;
    route: string;
    origin?: HTMLElement;
    start: number;
  } | null = null;
  const lamps = new Set<Lamp>();
  let powerBoard: Layout | null = null;
  const main = document.querySelector("main")!;
  const observed = new Set<Element>();
  const hoverSurge = menuSurges(
    particles,
    (el) => {
      const r = boxOf(el);
      const local: Point[] = [
        [r.left + 2, r.bottom - 2],
        [r.left + 5, r.bottom - 5],
        [r.right - 5, r.bottom - 5],
      ];
      if (!board) return local;
      const contact = board.menu.find((c) => c.el === el);
      if (contact) return reversed(contact.lead);
      const selected = board.menu.find(
        (c) => c.el.getAttribute("aria-current") === "page",
      );
      const lead = selected?.lead ?? [board.railTop];
      const branch = board.branches.find(
        (b) => board!.targets.get(b.id) === el,
      );
      if (branch && el.matches(".directory-grid > button")) {
        const icon = el.querySelector("svg:first-child");
        const path: Point[] = [...lead, ...board.feedBus, ...branch.feed];
        if (icon && Math.abs(branch.port[0] - r.left) < 3) {
          const face = boxOf(icon);
          // Enter through the icon socket, then run below the copy to the arrow socket.
          path.push(
            [face.left - 2, branch.port[1]],
            [face.left - 2, r.bottom - 9],
            [face.left + 5, r.bottom - 2],
            [r.right - 27, r.bottom - 2],
            [r.right - 16, r.bottom - 13],
            [r.right - 16, branch.port[1] + 9],
          );
        }
        return path;
      }
      const tabs = el.closest(
        ".section-nav,.hc-view-tabs,.lc-tabs,.flows-tabs,.teacher-directory-tabs,.account-tabs",
      );
      if (tabs) {
        const strip = boxOf(tabs),
          x = Math.round((r.left + r.right) / 2),
          y = strip.bottom - 2;
        if (el.closest(".section-nav"))
          return [...lead, [board.railX, y], [x - 4, y], [x, r.bottom - 3]];
        return [
          [strip.left + 1, y],
          [x - 4, y],
          [x, r.bottom - 3],
        ];
      }
      return local;
    },
    () => moving && !disposed,
  );
  function removeLamp(lamp: Lamp) {
    lamp.animation.cancel();
    lamp.node.remove();
    lamps.delete(lamp);
  }
  function clearLamps() {
    for (const lamp of [...lamps]) removeLamp(lamp);
  }
  function clearArrival() {
    clearTimeout(arriveTimer);
    if (arrival) {
      arrival.removeAttribute("data-circuit-arrived");
      arrival = null;
    }
    root.querySelector(".circuit-impact")?.remove();
  }
  function carrier(
    points: Point[],
    kind: Lamp["kind"],
    speed: number,
    phase = 0,
    cool = false,
    onEnd?: () => void,
  ) {
    const d = pathData(points),
      length = lengthOf(points);
    if (!d || length < 5 || !moving || disposed) return;
    const node = document.createElement("span");
    node.className = `circuit-carrier ${kind}${cool ? " cool" : ""}`;
    node.style.offsetPath = `path('${d}')`;
    const duration =
      kind === "click"
        ? clamp((length / speed) * 1000, 260, 1150)
        : Math.max(1500, (length / speed) * 1000);
    particles.append(node);
    const animation = node.animate(
      [{ offsetDistance: "0%" }, { offsetDistance: "100%" }],
      {
        duration,
        iterations: kind === "click" ? 1 : Infinity,
        easing: "linear",
      },
    );
    animation.currentTime =
      kind === "click"
        ? phase * duration
        : (phase * duration + performance.now()) % duration;
    const threshold =
      kind === "charge"
        ? 0.025 +
          ([...lamps].filter((l) => l.kind === "charge").length % 8) * 0.107
        : 0;
    const lamp = { node, animation, kind, threshold };
    lamps.add(lamp);
    if (kind === "click")
      animation.onfinish = () => {
        removeLamp(lamp);
        onEnd?.();
      };
    else if (kind === "charge" && energy < threshold) {
      node.hidden = true;
      animation.pause();
    } else
      animation.updatePlaybackRate(1 + energy * (kind === "charge" ? 4 : 3.2));
  }
  function cycle(branch: Branch, tab: Contact | undefined): Point[] {
    if (!board) return [];
    const menuLead = tab ? reversed(tab.lead) : [board.railTop];
    return tidy([
      ...board.feedBus,
      ...branch.feed,
      ...branch.drain,
      [board.right[0], board.headRight[1]],
      board.headRight,
      ...reversed(board.headerBus),
      ...menuLead,
      ...reversed(menuLead),
    ]);
  }
  function ambient() {
    if (!board || !moving) return;
    const branches = board.branches,
      menus = board.menu;
    if (!branches.length) {
      const last = menus.at(-1);
      const loop = tidy([
        ...(last?.lead ?? [board.railTop]),
        ...board.headerBus,
        ...reversed(board.headerBus),
        ...reversed(last?.lead ?? []),
      ]);
      carrier(loop, "baseload", 105, 0.17);
      carrier(loop, "baseload", 78, 0.62, true);
      return;
    }
    for (let i = 0; i < branches.length; i++) {
      const loop = cycle(
        branches[i],
        menus.length ? menus[(i + 2) % menus.length] : undefined,
      );
      carrier(
        loop,
        "baseload",
        80 + (i % 3) * 15,
        (0.13 + i * 0.27) % 1,
        i % 2 === 1,
      );
    }
    // The menu has its own closed route, so it stays live while the page currents travel.
    if (menus.length) {
      const last = menus.at(-1)!;
      carrier(
        tidy([
          ...last.lead,
          ...board.headerBus,
          ...reversed(board.headerBus),
          ...reversed(last.lead),
        ]),
        "baseload",
        94,
        0.09,
        true,
      );
    }
    const supply = branches.find((b) => b.id.startsWith("subject-map"));
    if (board.route === "home" && supply) {
      const shoulder = board.outlets.filter((o) =>
        o.branch.id.includes("bank-"),
      );
      for (const [i, outlet] of shoulder.entries()) {
        if (i % 2) continue;
        const returnWire =
          i === 0
            ? { rim: board.optic, branch: supply }
            : board.outlets.find((o) => o.branch.id === "optic:east");
        if (!returnWire?.rim.length) continue;
        const loop = tidy([
          ...outlet.rim,
          ...connectWires(reversed(outlet.branch.feed), returnWire.branch.feed),
          ...reversed(returnWire.rim),
        ]);
        // Both ends are physical package pins. A fresh packet is emitted at the next period.
        carrier(loop, "baseload", 66 + i * 9, 0.19 + i * 0.2, i === 2);
      }
      branches.forEach((branch, i) => {
        const path = powerPath(board!, branch);
        if (!path.length) return;
        const outlet = board!.outlets.find(
          (o) => o.rim[0][0] === path[0][0] && o.rim[0][1] === path[0][1],
        ) ?? { branch: supply, rim: board!.optic };
        const homeward = connectWires(
          branch.drain,
          reversed(outlet.branch.drain),
        );
        const warm = tidy([...path, ...homeward, ...reversed(outlet.rim)]);
        carrier(warm, "charge", 160 + i * 8, (i * 0.19) % 1, i % 3 === 2);
      });
      const last = menus.at(-1);
      if (last) {
        const fromDial = tidy([
          ...board.optic,
          ...reversed(supply.feed),
          ...reversed(board.feedBus),
          ...reversed(last.lead),
        ]);
        carrier([...fromDial, ...reversed(fromDial)], "charge", 170, 0.08);
      }
      for (const [i, outlet] of board.outlets.entries()) {
        if (outlet.branch.id.includes("bank-") && i % 2 === 0) continue;
        const viaRight = tidy([
          ...outlet.rim,
          ...outlet.branch.drain,
          [board.right[0], board.headRight[1]],
          board.headRight,
          ...reversed(board.headerBus),
          ...board.feedBus,
          ...outlet.branch.feed,
          ...reversed(outlet.rim),
        ]);
        carrier(viaRight, "charge", 184 + 13 * i, 0.06 + 0.24 * i, true);
      }
    }
  }
  function arrive(branch: Branch) {
    flight = null;
    if (!board) return;
    clearArrival();
    const target = board.targets.get(branch.id);
    if (!target) return;
    root.dataset.arrival = branch.id;
    board.targets.forEach((el) => el.removeAttribute("data-circuit-focused"));
    target.setAttribute("data-circuit-focused", "");
    lastZone = branch.id;
    if (!moving) return;
    arrival = target;
    target.dataset.circuitArrived = "true";
    const flare = document.createElement("span");
    flare.className = "circuit-impact";
    flare.style.left = branch.port[0] + "px";
    flare.style.top = branch.port[1] + "px";
    particles.append(flare);
    arriveTimer = window.setTimeout(() => {
      clearArrival();
      if (board) etch(canvas, board);
    }, 680);
  }
  function launch(
    branch: Branch,
    contact?: Contact,
    start = performance.now(),
  ) {
    if (!board) return;
    for (const lamp of [...lamps]) if (lamp.kind === "click") removeLamp(lamp);
    clearArrival();
    const previous = board.branches.find(
      (v) => v.id === lastZone && v.id !== branch.id,
    );
    const activeMenu = board.menu.find(
      (c) => c.el.getAttribute("aria-current") === "page",
    );
    let path = contact
      ? tidy([...contact.lead, ...board.feedBus, ...branch.feed])
      : powerPath(board, branch);
    if (!path.length)
      path = previous
        ? connectWires(reversed(previous.feed), branch.feed)
        : tidy([...(activeMenu?.lead ?? []), ...board.feedBus, ...branch.feed]);
    etch(canvas, board, path);
    root.dataset.destination = branch.id;
    flight = { id: branch.id, route: board.route, origin: contact?.el, start };
    const phase =
      (performance.now() - start) /
      clamp((lengthOf(path) / 1120) * 1000, 260, 1150);
    if (!moving || lengthOf(path) < 5 || phase >= 1) {
      arrive(branch);
      return;
    }
    carrier(path, "click", 1120, Math.max(0, phase), false, () =>
      arrive(branch),
    );
  }
  function drainClick() {
    if (!pending || !board) return;
    const action = pending;
    pending = null;
    const contact = [...board.menu, ...board.header].find(
      (c) => c.el === action.nav || c.el.contains(action.el),
    );
    const sameView = action.route === board.route;
    const id = sameView
      ? action.el.closest<HTMLElement>("[data-circuit-zone]")?.dataset
          .circuitZone
      : undefined;
    let branch = board.branches.find((b) => b.id === id);
    if (
      !branch &&
      (!sameView ||
        action.el.closest(
          ".deck-brand,.rail-seal,.section-nav,.breadcrumbs,.finder",
        ) ||
        (contact && board.menu.includes(contact)))
    )
      branch = board.branches[0];
    if (branch)
      launch(
        branch,
        contact ??
          (!sameView
            ? board.menu.find(
                (c) => c.el.getAttribute("aria-current") === "page",
              )
            : undefined),
      );
    else if (contact && moving) {
      carrier(
        tidy([...reversed(board.feedBus), ...reversed(contact.lead)]),
        "click",
        940,
      );
    }
  }
  function rebuild() {
    frame = 0;
    if (disposed) return;
    const next = measure(root, board);
    if (!next) return;
    const elements = new Set<Element>([
      main,
      ...next.targets.values(),
      ...next.menu.map((c) => c.el),
    ]);
    for (const el of observed)
      if (!elements.has(el)) {
        resize.unobserve(el);
        observed.delete(el);
      }
    for (const el of elements)
      if (!observed.has(el)) {
        resize.observe(el);
        observed.add(el);
      }
    const stamp = JSON.stringify([
      next.geometryKey,
      next.width,
      next.height,
      next.drawer,
      next.menu.map((v) => v.point),
      next.header.map((v) => v.point),
      next.feedBus,
      next.optic,
      window.devicePixelRatio,
    ]);
    const changed = stamp !== signature,
      old = board;
    if (old)
      for (const [id, el] of old.targets)
        if (next.targets.get(id) !== el) {
          el.removeAttribute("data-circuit-zone");
          el.removeAttribute("data-circuit-focused");
          el.removeAttribute("data-circuit-arrived");
        }
    if (old?.route !== next.route) {
      hoverSurge.clear();
      flight = null;
      lastZone = "";
      root.dataset.destination = "";
      root.dataset.arrival = "";
      setEnergy(0, 0);
    }
    board = next;
    if (changed) {
      signature = stamp;
      clearLamps();
      clearArrival();
      root.dataset.route = next.route;
      root.dataset.fullscreen = String(
        !!main.querySelector(".flows-layout.immersive, :fullscreen"),
      );
      root.dataset.branches = String(next.branches.length);
      etch(canvas, next);
      powerBoard = null;
      if (energy > 0) {
        etch(power, next, undefined, true);
        powerBoard = next;
      }
      ambient();
      const carry = flight;
      if (carry && !pending && carry.route === next.route) {
        const target = next.branches.find((b) => b.id === carry.id);
        if (target)
          launch(
            target,
            [...next.menu, ...next.header].find((c) => c.el === carry.origin),
            carry.start,
          );
        else flight = null;
      }
    }
    drainClick();
  }
  function schedule() {
    if (!disposed && !frame) frame = requestAnimationFrame(rebuild);
  }
  const resize = new ResizeObserver(schedule);
  const mutation = new MutationObserver((records) => {
    if (
      records.some((record) =>
        [...record.addedNodes, ...record.removedNodes].some(
          (n) => n.nodeType === 1,
        ),
      )
    )
      schedule();
  });
  mutation.observe(main, { childList: true, subtree: true });
  function scrolled() {
    if (document.querySelector("dialog[open]")) return;
    hoverSurge.clear();
    schedule();
  }
  function clicked(event: MouseEvent) {
    if (!(event.target instanceof Element)) return;
    const el = event.target;
    if (el.closest(".mastery-deck")) return; // The rank core supplies its own subject bus.
    if (
      el.closest(".motion-control") ||
      (el.closest("textarea,input,select") &&
        !el.closest("[data-circuit-zone]"))
    )
      return;
    const nav =
      el.closest<HTMLElement>(
        ".instrument-rail button,.sidebar button,.topbar button",
      ) ?? undefined;
    pending = { el, nav, route: main.dataset.route ?? "home" };
    cancelAnimationFrame(clickFrame);
    clickFrame = requestAnimationFrame(() => {
      clickFrame = 0;
      schedule();
    });
  }
  function settled(event: Event) {
    if (
      event.target instanceof Element &&
      event.target.matches(".page,.sidebar,.flow-canvas,.context-bar")
    )
      schedule();
  }
  function setEnergy(value: number, velocity: number) {
    energy =
      moving && board?.route === "home" && Number.isFinite(value)
        ? clamp(value, 0, 1)
        : 0;
    root.style.setProperty("--charge", String(energy));
    if (energy > 0 && board && powerBoard?.geometryKey !== board.geometryKey) {
      etch(power, board, undefined, true);
      powerBoard = board;
    }
    root.dataset.energy = energy.toFixed(3);
    document.documentElement.style.setProperty(
      "--circuit-energy",
      String(energy),
    );
    root.dataset.polarity = energy === 0 ? "rest" : velocity < 0 ? "ccw" : "cw";
    for (const lamp of lamps) {
      if (lamp.kind === "click") continue;
      if (lamp.kind === "charge" && energy < lamp.threshold) {
        lamp.node.hidden = true;
        lamp.animation.pause();
        continue;
      }
      lamp.node.hidden = false;
      if (lamp.animation.playState === "paused") lamp.animation.play();
      lamp.animation.updatePlaybackRate(
        1 + energy * (lamp.kind === "charge" ? 4 : 3.2),
      );
    }
  }
  function rotor(event: Event) {
    const detail = (event as CustomEvent).detail;
    setEnergy(Number(detail?.energy), Number(detail?.velocity));
  }
  window.addEventListener("duli:rotor", rotor);
  document.addEventListener("click", clicked, true);
  window.addEventListener("resize", schedule);
  document.addEventListener("scroll", scrolled, true);
  document.addEventListener("animationend", settled, true);
  document.addEventListener("transitionend", settled, true);
  return {
    view() {
      schedule();
    },
    mode(enabled: boolean) {
      moving = enabled;
      hoverSurge.clear();
      setEnergy(0, 0);
      signature = "";
      clearLamps();
      clearArrival();
      schedule();
    },
    close() {
      disposed = true;
      hoverSurge.close();
      cancelAnimationFrame(frame);
      cancelAnimationFrame(clickFrame);
      clearArrival();
      clearLamps();
      resize.disconnect();
      mutation.disconnect();
      window.removeEventListener("duli:rotor", rotor);
      document.removeEventListener("click", clicked, true);
      window.removeEventListener("resize", schedule);
      document.removeEventListener("scroll", scrolled, true);
      document.removeEventListener("animationend", settled, true);
      document.removeEventListener("transitionend", settled, true);
      board?.targets.forEach((el) => {
        el.removeAttribute("data-circuit-zone");
        el.removeAttribute("data-circuit-focused");
      });
    },
  };
}

export function CircuitLayer({
  route,
  drawer,
}: {
  route: string;
  drawer: boolean;
}) {
  const root = useRef<HTMLDivElement>(null),
    canvas = useRef<HTMLCanvasElement>(null),
    power = useRef<HTMLCanvasElement>(null),
    particles = useRef<HTMLDivElement>(null);
  const runtime = useRef<ReturnType<typeof controller> | null>(null);
  const moving = useMotionEnabled();
  useLayoutEffect(() => {
    if (
      !root.current ||
      !canvas.current ||
      !power.current ||
      !particles.current
    )
      return;
    runtime.current = controller(
      root.current,
      canvas.current,
      power.current,
      particles.current,
    );
    return () => {
      runtime.current?.close();
      runtime.current = null;
    };
  }, []);
  useLayoutEffect(() => {
    runtime.current?.view();
  }, [route, drawer]);
  useLayoutEffect(() => {
    runtime.current?.mode(moving);
  }, [moving]);
  return (
    <div className="circuit-overlay" ref={root} aria-hidden="true">
      <canvas ref={canvas} />
      <canvas className="circuit-power" ref={power} />
      <div ref={particles} className="circuit-particles" />
    </div>
  );
}
