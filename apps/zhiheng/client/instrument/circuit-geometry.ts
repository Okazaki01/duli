export type Point = [number, number];
export type Box = { left: number; top: number; right: number; bottom: number };
export type Socket = { id: string; box: Box; contacts: Point[] };
export type Branch = { id: string; port: Point; feed: Point[]; drain: Point[] };

const same = (a: Point, b: Point) => a[0] === b[0] && a[1] === b[1];
const key = ([x, y]: Point) => `${x}/${y}`;
export const lengthOf = (points: Point[]) =>
  points
    .slice(1)
    .reduce(
      (sum, b, i) => sum + Math.hypot(b[0] - points[i][0], b[1] - points[i][1]),
      0,
    );

/** Join two already etched wires at their nearest shared junction. */
export function connectWires(upstream: Point[], downstream: Point[]): Point[] {
  let best = tidy([...upstream, ...downstream]),
    cost = lengthOf(best);
  for (let i = 1; i < upstream.length; i++)
    for (let j = 1; j < downstream.length; j++) {
      const a = upstream[i - 1],
        b = upstream[i],
        c = downstream[j - 1],
        d = downstream[j];
      const on = (p: Point, u: Point, v: Point) =>
        Math.abs(
          (p[0] - u[0]) * (v[1] - u[1]) - (p[1] - u[1]) * (v[0] - u[0]),
        ) < 0.001 &&
        p[0] >= Math.min(u[0], v[0]) &&
        p[0] <= Math.max(u[0], v[0]) &&
        p[1] >= Math.min(u[1], v[1]) &&
        p[1] <= Math.max(u[1], v[1]);
      const candidates: Point[] = [a, b, c, d, [a[0], c[1]], [c[0], a[1]]];
      for (const p of candidates) {
        if (!on(p, a, b) || !on(p, c, d)) continue;
        const path = tidy([...upstream.slice(0, i), p, ...downstream.slice(j)]);
        const distance = lengthOf(path);
        if (distance < cost) {
          cost = distance;
          best = path;
        }
      }
    }
  return best;
}

export function tidy(points: Point[]): Point[] {
  const out: Point[] = [];
  for (const point of points) {
    if (out.length && same(out[out.length - 1], point)) continue;
    if (out.length >= 2) {
      const [a, b] = out.slice(-2);
      const straight =
        (a[0] === b[0] && b[0] === point[0]) ||
        (a[1] === b[1] && b[1] === point[1]);
      const forward =
        (b[0] - a[0]) * (point[0] - b[0]) + (b[1] - a[1]) * (point[1] - b[1]) >
        0;
      if (straight && forward) out.pop();
    }
    out.push(point);
  }
  return out;
}

// The same chamfered polyline is used for etched copper and moving light.
export function pathData(raw: Point[]): string {
  const points = tidy(raw);
  if (points.length < 2) return "";
  const format = ([x, y]: Point) => `${+x.toFixed(1)} ${+y.toFixed(1)}`;
  let d = "M" + format(points[0]);
  for (let i = 1; i < points.length - 1; i++) {
    const a = points[i - 1],
      b = points[i],
      c = points[i + 1];
    const before = Math.hypot(a[0] - b[0], a[1] - b[1]),
      after = Math.hypot(c[0] - b[0], c[1] - b[1]);
    const cut = Math.min(3, before * 0.35, after * 0.35);
    d +=
      " L" +
      format([
        b[0] + ((a[0] - b[0]) * cut) / before,
        b[1] + ((a[1] - b[1]) * cut) / before,
      ]);
    d +=
      " L" +
      format([
        b[0] + ((c[0] - b[0]) * cut) / after,
        b[1] + ((c[1] - b[1]) * cut) / after,
      ]);
  }
  return d + " L" + format(points[points.length - 1]);
}

type Edge = { to: number; cost: number; axis: number };
type HeapItem = { cost: number; state: number };
class Queue {
  items: HeapItem[] = [];
  push(item: HeapItem) {
    let i = this.items.length;
    this.items.push(item);
    while (i) {
      const parent = (i - 1) >> 1;
      if (this.items[parent].cost <= item.cost) break;
      this.items[i] = this.items[parent];
      i = parent;
    }
    this.items[i] = item;
  }
  pop() {
    const top = this.items[0],
      tail = this.items.pop()!;
    if (!this.items.length) return top;
    let i = 0;
    while (2 * i + 1 < this.items.length) {
      let child = 2 * i + 1;
      if (
        child + 1 < this.items.length &&
        this.items[child + 1].cost < this.items[child].cost
      )
        child++;
      if (this.items[child].cost >= tail.cost) break;
      this.items[i] = this.items[child];
      i = child;
    }
    this.items[i] = tail;
    return top;
  }
}

export function routeBranches(
  bounds: Box,
  left: Point,
  right: Point,
  sockets: Socket[],
  avoid: Box[],
): Branch[] {
  const xs = new Set([left[0], right[0]]),
    ys = new Set([left[1], right[1]]);
  const obstacles = avoid.map((b) => ({
    left: b.left + 2,
    top: b.top + 2,
    right: b.right - 2,
    bottom: b.bottom - 2,
  }));
  function blocked(a: Point, b: Point) {
    const x0 = Math.min(a[0], b[0]),
      x1 = Math.max(a[0], b[0]),
      y0 = Math.min(a[1], b[1]),
      y1 = Math.max(a[1], b[1]);
    return obstacles.some(
      (r) => x1 > r.left && x0 < r.right && y1 > r.top && y0 < r.bottom,
    );
  }
  // Paired fan-outs meet at the socket, etched in the free gutter above or beside it.
  // Joined panels and clipped viewports can fall back to the shared bezel itself.
  function tail(socket: Socket, p: Point, sign: number): Point[] {
    const r = socket.box;
    const normal: Point =
      p[1] === r.top
        ? [0, -1]
        : p[1] === r.bottom
          ? [0, 1]
          : p[0] === r.left
            ? [-1, 0]
            : [1, 0];
    const tangent: Point = normal[0] ? [0, sign] : [sign, 0];
    const offset = (side: number, along: number): Point => [
      p[0] + side * normal[0] + along * tangent[0],
      p[1] + side * normal[1] + along * tangent[1],
    ];
    for (const depth of [7, 4]) {
      const points = [
        p,
        offset(0, 3),
        offset(depth, 3 + depth),
        offset(depth, depth + 15),
      ];
      if (
        points.every(
          ([x, y]) =>
            x >= bounds.left &&
            x <= bounds.right &&
            y >= bounds.top &&
            y <= bounds.bottom,
        ) &&
        points.slice(1).every((b, i) => !blocked(points[i], b))
      )
        return points;
    }
    return [p];
  }
  const approaches = sockets.map((socket) =>
    socket.contacts.map((port) => ({
      port,
      input: tail(socket, port, -1),
      output: tail(socket, port, 1),
    })),
  );
  function channelX(x: number) {
    if (x >= bounds.left && x <= bounds.right) xs.add(x);
  }
  function channelY(y: number) {
    if (y >= bounds.top && y <= bounds.bottom) ys.add(y);
  }
  for (const box of avoid) {
    for (const dx of [0, 5]) {
      channelX(box.left - dx);
      channelX(box.right + dx);
      channelY(box.top - dx);
      channelY(box.bottom + dx);
    }
  }
  for (const options of approaches)
    for (const option of options)
      for (const [x, y] of [
        option.port,
        option.input.at(-1)!,
        option.output.at(-1)!,
      ]) {
        channelX(x);
        channelY(y);
      }
  channelY(bounds.bottom);
  channelY(bounds.top);
  channelX(bounds.left);
  channelX(bounds.right);
  const cols = [...xs].sort((a, b) => a - b),
    rows = [...ys].sort((a, b) => a - b);
  const nodes: Point[] = [],
    adj: Edge[][] = [],
    index = new Map<string, number>();
  // A two-pixel bezel permits wiring shared borders of tightly joined panels.
  for (const y of rows)
    for (const x of cols) {
      const p: Point = [x, y];
      if (!blocked(p, p)) {
        index.set(key(p), nodes.length);
        nodes.push(p);
        adj.push([]);
      }
    }
  function join(a: Point, b: Point, axis: number) {
    const i = index.get(key(a)),
      j = index.get(key(b));
    if (i === undefined || j === undefined || blocked(a, b)) return;
    const cost = Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]);
    adj[i].push({ to: j, cost, axis });
    adj[j].push({ to: i, cost, axis });
  }
  for (let y = 0; y < rows.length; y++)
    for (let x = 0; x < cols.length; x++) {
      const p: Point = [cols[x], rows[y]];
      if (x) join([cols[x - 1], rows[y]], p, 1);
      if (y) join([cols[x], rows[y - 1]], p, 2);
    }
  function tree(start: Point) {
    const source = index.get(key(start)),
      costs = new Float64Array(nodes.length * 3).fill(Infinity),
      prev = new Int32Array(nodes.length * 3).fill(-1);
    const queue = new Queue();
    if (source !== undefined) {
      costs[source * 3] = 0;
      queue.push({ state: source * 3, cost: 0 });
    }
    while (queue.items.length) {
      const { state, cost } = queue.pop();
      if (cost !== costs[state]) continue;
      for (const edge of adj[Math.floor(state / 3)]) {
        const next = edge.to * 3 + edge.axis,
          newCost =
            cost + edge.cost + (state % 3 && state % 3 !== edge.axis ? 10 : 0);
        if (newCost < costs[next]) {
          costs[next] = newCost;
          prev[next] = state;
          queue.push({ state: next, cost: newCost });
        }
      }
    }
    return (end: Point) => {
      const id = index.get(key(end));
      if (id === undefined) return [];
      let state = id * 3;
      for (const offset of [1, 2])
        if (costs[id * 3 + offset] < costs[state]) state = id * 3 + offset;
      if (!Number.isFinite(costs[state])) return [];
      const points: Point[] = [];
      while (state >= 0) {
        points.push(nodes[Math.floor(state / 3)]);
        state = prev[state];
      }
      return tidy(points.reverse());
    };
  }
  const feed = tree(left),
    drain = tree(right);
  const branches: Branch[] = [];
  for (const [i, socket] of sockets.entries()) {
    for (const { port, input, output } of approaches[i]) {
      const first = feed(input.at(-1)!),
        second = drain(output.at(-1)!);
      if (first.length && second.length) {
        branches.push({
          id: socket.id,
          port,
          feed: tidy([...first, ...input.slice().reverse()]),
          drain: tidy([...output, ...second.reverse()]),
        });
        break;
      }
    }
  }
  return branches;
}
