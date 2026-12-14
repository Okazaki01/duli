import { lengthOf, pathData, tidy, type Point } from "./circuit-geometry";

// Only the newest brush across a menu is visible. Geometry comes from the
// circuit already on screen; pointer entry does not wait for a routing frame.
export function menuSurges(
  layer: HTMLElement,
  resolve: (el: HTMLElement) => Point[],
  enabled: () => boolean,
) {
  const selector =
    '.directory-grid > button,.section-nav button,.sidebar .nav-item,.sidebar .nav-branch,.sidebar .nav-back,.hc-view-tabs [role="tab"],.lc-tabs button,.flows-tabs button,.teacher-directory-tabs button,.account-tabs button';
  const flash = document.createElement("canvas"),
    head = document.createElement("i");
  flash.className = "menu-voltage-line";
  head.className = "menu-voltage-head";
  flash.hidden = head.hidden = true;
  layer.append(flash, head);
  let marked: HTMLElement | null = null,
    headRun: Animation | null = null,
    lineRun: Animation | null = null;
  let lastPaint:{x:number;y:number;w:number;h:number}|null=null;
  function clear() {
    if (marked) delete marked.dataset.surgeFocus;
    marked = null;
    headRun?.cancel();
    lineRun?.cancel();
    headRun = lineRun = null;
    head.hidden = flash.hidden = true;
  }
  function fire(el: HTMLElement) {
    if (marked === el) return;
    clear();
    marked = el;
    el.dataset.surgeFocus = "true";
    if (!enabled()) return;
    const points = tidy(resolve(el));
    if (points.length < 2) return;
    const d = pathData(points),
      distance = lengthOf(points);
    if (distance < 2) return;
    const xs = points.map((p) => p[0]),
      ys = points.map((p) => p[1]);
    const x = Math.floor(Math.min(...xs)) - 8,
      y = Math.floor(Math.min(...ys)) - 8;
    const w = Math.ceil(Math.max(...xs)) - x + 9,
      h = Math.ceil(Math.max(...ys)) - y + 9;
    // Reuse the viewport bitmap during rapid pointer crossings; clear just its prior ink.
    if(flash.width!==layer.clientWidth||flash.height!==layer.clientHeight){
      flash.width=layer.clientWidth;flash.height=layer.clientHeight;lastPaint=null;
    }
    const ctx = flash.getContext("2d");
    if (!ctx) return;
    const wire = new Path2D(d);
    if(lastPaint)ctx.clearRect(lastPaint.x,lastPaint.y,lastPaint.w,lastPaint.h);
    lastPaint={x,y,w,h};
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    for (const [color, width] of [
      ["#ff653b2a", 10],
      ["#ffa366ad", 4.2],
      ["#fff2d5", 1.7],
    ] as const) {
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.stroke(wire);
    }
    flash.hidden = false;
    head.hidden = false;
    head.style.offsetPath = `path('${d}')`;
    const duration = Math.min(134, Math.max(78, distance * 0.105));
    lineRun = flash.animate(
      [{ opacity: 0.84 }, { opacity: 0.37, offset: 0.44 }, { opacity: 0 }],
      { duration: duration + 130, fill: "forwards" },
    );
    headRun = head.animate(
      [
        { offsetDistance: "0%", opacity: 0.9 },
        { offsetDistance: "90%", opacity: 1, offset: 0.86 },
        { offsetDistance: "100%", opacity: 0 },
      ],
      { duration, easing: "ease-out", fill: "forwards" },
    );
    const current = headRun;
    headRun.onfinish = () => {
      if (headRun === current) head.hidden = true;
    };
    const line = lineRun;
    lineRun.onfinish = () => {
      if (lineRun === line) flash.hidden = true;
    };
  }
  function enter(event: Event) {
    if (!(event.target instanceof Element)) return;
    if (
      event instanceof PointerEvent &&
      (event.pointerType === "touch") !== (event.type === "pointerdown")
    )
      return;
    const el = event.target.closest<HTMLElement>(selector);
    if (!el || el.matches(":disabled")) return;
    if (event.type === "focusin" && !el.matches(":focus-visible")) return;
    fire(el);
  }
  function leave(event: Event) {
    if (
      !marked ||
      !(event.target instanceof Node) ||
      !marked.contains(event.target)
    )
      return;
    const related = (event as FocusEvent).relatedTarget;
    if (related instanceof Node && marked.contains(related)) return;
    clear();
  }
  document.addEventListener("pointerover", enter, true);
  document.addEventListener("pointerdown", enter, true);
  document.addEventListener("focusin", enter, true);
  document.addEventListener("pointerout", leave, true);
  document.addEventListener("focusout", leave, true);
  return {
    clear,
    close() {
      clear();
      flash.remove();
      head.remove();
      document.removeEventListener("pointerover", enter, true);
      document.removeEventListener("pointerdown", enter, true);
      document.removeEventListener("focusin", enter, true);
      document.removeEventListener("pointerout", leave, true);
      document.removeEventListener("focusout", leave, true);
    },
  };
}
