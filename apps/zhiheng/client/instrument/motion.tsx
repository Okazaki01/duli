import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Activity } from "lucide-react";

const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const Motion = createContext(false);
type Preference = "system" | "still";
const PreferenceContext = createContext<{
  value: Preference;
  change: (value: Preference) => void;
} | null>(null);

function subscribe(onChange: () => void) {
  reducedMotion.addEventListener("change", onChange);
  document.addEventListener("visibilitychange", onChange);
  return () => {
    reducedMotion.removeEventListener("change", onChange);
    document.removeEventListener("visibilitychange", onChange);
  };
}

export function MotionProvider({ children }: { children: ReactNode }) {
  const [preference, setPreference] = useState<Preference>("system");
  const allowed = useSyncExternalStore(
    subscribe,
    () => !document.hidden && !reducedMotion.matches,
  );
  const enabled = allowed && preference === "system";
  useLayoutEffect(() => {
    document.documentElement.dataset.motion = enabled ? "on" : "off";
  }, [enabled]);
  useEffect(() => {
    if (
      !enabled ||
      !window.matchMedia("(hover: hover) and (pointer: fine)").matches
    )
      return;
    let surface: HTMLElement | null = null,
      frame = 0,
      x = 0,
      y = 0;
    function clear() {
      cancelAnimationFrame(frame);
      frame = 0;
      if (surface) {
        surface.style.removeProperty("--light-x");
        surface.style.removeProperty("--light-y");
        surface.removeAttribute("data-lit");
        surface = null;
      }
    }
    function update(event: PointerEvent) {
      if (event.pointerType !== "mouse") return;
      const next =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>("[data-reflect]")
          : null;
      if (surface !== next) {
        clear();
        surface = next;
      }
      if (!surface) return;
      x = event.clientX;
      y = event.clientY;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (!surface) return;
        const bounds = surface.getBoundingClientRect();
        surface.style.setProperty("--light-x", `${x - bounds.left}px`);
        surface.style.setProperty("--light-y", `${y - bounds.top}px`);
        surface.setAttribute("data-lit", "");
      });
    }
    document.addEventListener("pointermove", update, { passive: true });
    document.documentElement.addEventListener("pointerleave", clear);
    window.addEventListener("blur", clear);
    return () => {
      clear();
      document.removeEventListener("pointermove", update);
      document.documentElement.removeEventListener("pointerleave", clear);
      window.removeEventListener("blur", clear);
    };
  }, [enabled]);
  return (
    <PreferenceContext.Provider
      value={{ value: preference, change: setPreference }}
    >
      <Motion.Provider value={enabled}>{children}</Motion.Provider>
    </PreferenceContext.Provider>
  );
}

export function useMotionEnabled() {
  return useContext(Motion);
}

export function MotionControl() {
  const preference = useContext(PreferenceContext);
  if (!preference) return null;
  return (
    <label className="motion-control">
      <Activity size={14} />
      <select
        aria-label="界面动效"
        value={preference.value}
        onChange={(e) => preference.change(e.target.value as Preference)}
      >
        <option value="system">动效 · 随系统</option>
        <option value="still">动效 · 静态</option>
      </select>
    </label>
  );
}
