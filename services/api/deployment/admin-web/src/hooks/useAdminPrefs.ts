import { useEffect } from "react";
import { useMediaQuery } from "./useMotionPrefs";

let webglCache: boolean | null = null;
/** One-time WebGL capability probe; without it the console falls back to the flat look. */
export function hasWebGL() {
  if (webglCache !== null) return webglCache;
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
    webglCache = !!gl;
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
  } catch {
    webglCache = false;
  }
  return webglCache;
}

export interface AdminPrefs {
  /** OS-level prefers-reduced-motion */
  systemReducedMotion: boolean;
  /** WebGL available in this browser */
  webgl: boolean;
  /** effective: render flat (reduced motion or no WebGL) */
  flat: boolean;
  /** effective: calm animations (follows the device setting) */
  reduced: boolean;
  /** effective: pointer tilt allowed (3D on, motion allowed, fine pointer) */
  canTilt: boolean;
}

/** Console display mode derived from the device: no in-app toggles. */
export function useAdminPrefs(): AdminPrefs {
  const systemReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const fine = useMediaQuery("(hover: hover) and (pointer: fine)");
  const webgl = typeof window !== "undefined" && hasWebGL();
  const reduced = systemReducedMotion;
  const flat = reduced || !webgl;
  return {
    systemReducedMotion,
    webgl,
    flat,
    reduced,
    canTilt: !flat && fine,
  };
}

/** Mirror effective prefs onto <html> as data-depth / data-motion; mount once in AdminLayout. */
export function useApplyAdminPrefs() {
  const { flat, reduced } = useAdminPrefs();
  useEffect(() => {
    const root = document.documentElement;
    if (flat) root.dataset.depth = "flat";
    else delete root.dataset.depth;
    if (reduced) root.dataset.motion = "reduced";
    else delete root.dataset.motion;
  }, [flat, reduced]);
  useEffect(() => {
    // drop the retired in-app toggle storage so old choices never linger
    try {
      localStorage.removeItem("duli-admin-prefs");
    } catch {
      /* storage unavailable */
    }
    return () => {
      const root = document.documentElement;
      delete root.dataset.depth;
      delete root.dataset.motion;
    };
  }, []);
}
