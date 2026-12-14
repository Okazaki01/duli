import typography from "@tailwindcss/typography";
import containerQueries from "@tailwindcss/container-queries";
import animate from "tailwindcss-animate";

/** @type {import('tailwindcss').Config} */
export default {
  darkMode: ["class"],
  content: ["index.html", "src/**/*.{js,ts,jsx,tsx,html,css}"],
  theme: {
    container: {
      center: true,
      padding: "2rem",
      screens: {
        "2xl": "1400px",
      },
    },
    extend: {
      colors: {
        border: "oklch(var(--border) / <alpha-value>)",
        input: "oklch(var(--input) / <alpha-value>)",
        ring: "oklch(var(--ring) / <alpha-value>)",
        background: "oklch(var(--background) / <alpha-value>)",
        foreground: "oklch(var(--foreground) / <alpha-value>)",
        primary: {
          DEFAULT: "oklch(var(--primary) / <alpha-value>)",
          foreground: "oklch(var(--primary-foreground) / <alpha-value>)",
        },
        secondary: {
          DEFAULT: "oklch(var(--secondary) / <alpha-value>)",
          foreground: "oklch(var(--secondary-foreground) / <alpha-value>)",
        },
        destructive: {
          DEFAULT: "oklch(var(--destructive) / <alpha-value>)",
          foreground: "oklch(var(--destructive-foreground) / <alpha-value>)",
        },
        muted: {
          DEFAULT: "oklch(var(--muted) / <alpha-value>)",
          foreground: "oklch(var(--muted-foreground) / <alpha-value>)",
        },
        accent: {
          DEFAULT: "oklch(var(--accent) / <alpha-value>)",
          foreground: "oklch(var(--accent-foreground) / <alpha-value>)",
        },
        popover: {
          DEFAULT: "oklch(var(--popover) / <alpha-value>)",
          foreground: "oklch(var(--popover-foreground) / <alpha-value>)",
        },
        card: {
          DEFAULT: "oklch(var(--card) / <alpha-value>)",
          foreground: "oklch(var(--card-foreground) / <alpha-value>)",
        },
        chart: {
          1: "oklch(var(--chart-1) / <alpha-value>)",
          2: "oklch(var(--chart-2) / <alpha-value>)",
          3: "oklch(var(--chart-3) / <alpha-value>)",
          4: "oklch(var(--chart-4) / <alpha-value>)",
          5: "oklch(var(--chart-5) / <alpha-value>)",
        },
        success: {
          DEFAULT: "oklch(var(--success) / <alpha-value>)",
          foreground: "oklch(var(--success-foreground) / <alpha-value>)",
        },
        warning: {
          DEFAULT: "oklch(var(--warning) / <alpha-value>)",
          foreground: "oklch(var(--warning-foreground) / <alpha-value>)",
        },
        sidebar: {
          DEFAULT: "oklch(var(--sidebar) / <alpha-value>)",
          foreground: "oklch(var(--sidebar-foreground) / <alpha-value>)",
          primary: "oklch(var(--sidebar-primary) / <alpha-value>)",
          "primary-foreground": "oklch(var(--sidebar-primary-foreground) / <alpha-value>)",
          accent: "oklch(var(--sidebar-accent) / <alpha-value>)",
          "accent-foreground": "oklch(var(--sidebar-accent-foreground) / <alpha-value>)",
          border: "oklch(var(--sidebar-border) / <alpha-value>)",
          ring: "oklch(var(--sidebar-ring) / <alpha-value>)",
        },
      },
      fontFamily: {
        display: ["var(--font-display)", "serif"],
        body: ["var(--font-body)", "sans-serif"],
        mono: ["var(--font-mono)", "monospace"],
      },
      borderRadius: {
        lg: "var(--radius)",
        md: "calc(var(--radius) - 2px)",
        sm: "calc(var(--radius) - 4px)",
      },
      boxShadow: {
        xs: "0 1px 2px 0 rgba(0,0,0,0.05)",
        subtle: "0 1px 0 0 oklch(1 0 0 / 0.04) inset, 0 1px 2px 0 oklch(0 0 0 / 0.35)",
        elevated: "0 1px 0 0 oklch(1 0 0 / 0.05) inset, 0 12px 32px -12px oklch(0 0 0 / 0.6), 0 2px 6px -2px oklch(0 0 0 / 0.4)",
        window: "0 0 0 1px oklch(var(--border) / 0.9), 0 30px 60px -24px oklch(0 0 0 / 0.75)",
        "node-lit": "0 0 0 1px oklch(var(--primary) / 0.6), 0 0 18px -4px oklch(var(--primary) / 0.35)",
        "window-3d": "0 0 0 1px oklch(var(--border) / 0.9), inset 0 1px 0 0 oklch(var(--platinum) / 0.08), 30px 50px 80px -30px oklch(0 0 0 / 0.8), 8px 14px 24px -12px oklch(0 0 0 / 0.5)",
        lift: "inset 0 1px 0 0 oklch(var(--platinum) / 0.07), 0 24px 48px -20px oklch(0 0 0 / 0.7), 0 0 0 1px oklch(var(--primary) / 0.22)",
        "depth-1": "inset 0 1px 0 0 oklch(var(--metal-hi) / 0.08), 0 2px 4px -1px oklch(0 0 0 / 0.45), 0 8px 16px -8px oklch(0 0 0 / 0.5)",
        "depth-2": "inset 0 1px 0 0 oklch(var(--metal-hi) / 0.1), 0 4px 8px -2px oklch(0 0 0 / 0.45), 0 18px 36px -14px oklch(0 0 0 / 0.65), 0 40px 70px -40px oklch(0 0 0 / 0.6)",
        "depth-3": "inset 0 1px 0 0 oklch(var(--metal-hi) / 0.12), inset 0 -1px 0 0 oklch(0 0 0 / 0.4), 0 6px 12px -4px oklch(0 0 0 / 0.5), 0 30px 60px -22px oklch(0 0 0 / 0.75), 0 70px 120px -50px oklch(var(--gold-deep) / 0.18)",
        bevel: "inset 0 1px 0 0 oklch(var(--metal-hi) / 0.18), inset 0 -1px 0 0 oklch(0 0 0 / 0.45), 0 1px 2px 0 oklch(0 0 0 / 0.4)",
        "nav-active": "inset 0 -1px 0 0 oklch(var(--primary) / 0.9)",
        kpi: "inset 0 1px 0 0 oklch(var(--metal-hi) / 0.12), inset 0 -1px 0 0 oklch(0 0 0 / 0.45), 0 10px 24px -12px oklch(0 0 0 / 0.7), 0 36px 60px -36px oklch(var(--gold-deep) / 0.22)",
        tooltip: "inset 0 1px 0 0 oklch(var(--platinum) / 0.1), 0 16px 32px -12px oklch(0 0 0 / 0.7)",
        well: "inset 0 2px 6px 0 oklch(0 0 0 / 0.6), inset 0 -1px 0 0 oklch(var(--platinum) / 0.04)",
        "entry-hover": "inset 0 1px 0 0 oklch(var(--metal-hi) / 0.14), 0 18px 36px -16px oklch(0 0 0 / 0.75), 0 0 0 1px oklch(var(--primary) / 0.28)",
        "dev-zone": "inset 0 1px 0 0 oklch(var(--metal-hi) / 0.14), 0 20px 44px -20px oklch(0 0 0 / 0.75), 0 50px 90px -50px oklch(var(--accent) / 0.28)",
      },
      keyframes: {
        "accordion-down": {
          from: { height: "0" },
          to: { height: "var(--radix-accordion-content-height)" },
        },
        "accordion-up": {
          from: { height: "var(--radix-accordion-content-height)" },
          to: { height: "0" },
        },
        "caret-blink": {
          "0%,70%,100%": { opacity: "1" },
          "20%,50%": { opacity: "0" },
        },
        "trace-flow": {
          from: { strokeDashoffset: "240" },
          to: { strokeDashoffset: "0" },
        },
        "trace-light": {
          from: { strokeDashoffset: "1", opacity: "0.4" },
          to: { strokeDashoffset: "0", opacity: "1" },
        },
        "trace-pulse": {
          "0%": { strokeDashoffset: "0.14", opacity: "0" },
          "15%": { opacity: "0.9" },
          "85%": { opacity: "0.9" },
          "100%": { strokeDashoffset: "-1", opacity: "0" },
        },
        "node-pulse": {
          "0%,100%": { opacity: "0.55" },
          "50%": { opacity: "1" },
        },
        "fade-up": {
          from: { opacity: "0", transform: "translateY(12px)" },
          to: { opacity: "1", transform: "translateY(0)" },
        },
        "screen-swap": {
          from: { opacity: "0", transform: "translateY(6px) scale(0.99)" },
          to: { opacity: "1", transform: "translateY(0) scale(1)" },
        },
        "flip-in": {
          from: { opacity: "0", transform: "perspective(1200px) rotateY(-28deg) translateZ(-80px)", filter: "blur(3px)" },
          to: { opacity: "1", transform: "perspective(1200px) rotateY(0deg) translateZ(0)", filter: "blur(0)" },
        },
        "depth-rise": {
          from: { opacity: "0", transform: "perspective(1200px) translate3d(0, 24px, -60px) rotateX(6deg)" },
          to: { opacity: "1", transform: "perspective(1200px) translate3d(0, 0, 0) rotateX(0deg)" },
        },
        "orbit-slow": {
          "0%,100%": { transform: "rotateX(14deg) rotateY(-10deg)" },
          "50%": { transform: "rotateX(10deg) rotateY(10deg)" },
        },
        "sheen-pass": {
          from: { backgroundPosition: "120% 0" },
          to: { backgroundPosition: "-20% 0" },
        },
        "light-sweep": {
          "0%": { backgroundPosition: "-40% 0" },
          "100%": { backgroundPosition: "140% 0" },
        },
        "float-z": {
          "0%,100%": { transform: "translateZ(0) translateY(0)" },
          "50%": { transform: "translateZ(24px) translateY(-6px)" },
        },
        "spin-slow-3d": {
          from: { transform: "rotateX(58deg) rotateZ(0deg)" },
          to: { transform: "rotateX(58deg) rotateZ(360deg)" },
        },
        "rise-in": {
          from: { opacity: "0", transform: "perspective(1000px) translateZ(-140px) rotateX(18deg)" },
          to: { opacity: "1", transform: "perspective(1000px) translateZ(0) rotateX(0deg)" },
        },
        "nav-indicator": {
          from: { transform: "translateX(-50%) scaleX(0)" },
          to: { transform: "translateX(-50%) scaleX(1)" },
        },
        "core-breathe": {
          "0%,100%": { opacity: "0.85", transform: "scale(1)" },
          "50%": { opacity: "1", transform: "scale(1.04)" },
        },
        "halo-lit": {
          from: { opacity: "0.5", transform: "scale(0.92)" },
          to: { opacity: "1", transform: "scale(1.08)" },
        },
        "bar-grow": {
          from: { transform: "scaleY(0)", opacity: "0.4" },
          to: { transform: "scaleY(1)", opacity: "1" },
        },
        "progress-fill": {
          from: { transform: "scaleX(0)" },
          to: { transform: "scaleX(1)" },
        },
        "ring-draw": {
          from: { strokeDashoffset: "1" },
          to: { strokeDashoffset: "var(--ring-offset, 0)" },
        },
        "status-pulse": {
          "0%,100%": { opacity: "0.6" },
          "50%": { opacity: "1" },
        },
      },
      animation: {
        "accordion-down": "accordion-down 0.2s ease-out",
        "accordion-up": "accordion-up 0.2s ease-out",
        "caret-blink": "caret-blink 1.25s ease-out infinite",
        "trace-flow": "trace-flow 9s linear infinite",
        "trace-light": "trace-light 0.45s cubic-bezier(0.2, 0.8, 0.2, 1) forwards",
        "trace-pulse": "trace-pulse 2.6s cubic-bezier(0.4, 0, 0.2, 1) 0.3s infinite both",
        "node-pulse": "node-pulse 2.4s ease-in-out infinite",
        "fade-up": "fade-up 0.6s cubic-bezier(0.2, 0.8, 0.2, 1) both",
        "screen-swap": "screen-swap 0.35s cubic-bezier(0.2, 0.8, 0.2, 1) both",
        "flip-in": "flip-in 0.6s cubic-bezier(0.2, 0.8, 0.2, 1) both",
        "depth-rise": "depth-rise 0.8s cubic-bezier(0.2, 0.8, 0.2, 1) both",
        "orbit-slow": "orbit-slow 18s ease-in-out infinite",
        "sheen-pass": "sheen-pass 1.1s cubic-bezier(0.2, 0.8, 0.2, 1) both",
        "light-sweep": "light-sweep 6s cubic-bezier(0.4, 0, 0.2, 1) infinite",
        "float-z": "float-z 9s ease-in-out infinite",
        "spin-slow-3d": "spin-slow-3d 60s linear infinite",
        "rise-in": "rise-in 0.9s cubic-bezier(0.2, 0.8, 0.2, 1) both",
        "nav-indicator": "nav-indicator 0.35s cubic-bezier(0.2, 0.8, 0.2, 1) both",
        "core-breathe": "core-breathe 4.8s ease-in-out infinite",
        "halo-lit": "halo-lit 0.4s cubic-bezier(0.2, 0.8, 0.2, 1) both",
        "bar-grow": "bar-grow 0.9s cubic-bezier(0.2, 0.8, 0.2, 1) both",
        "progress-fill": "progress-fill 1s cubic-bezier(0.2, 0.8, 0.2, 1) both",
        "ring-draw": "ring-draw 1.4s cubic-bezier(0.2, 0.8, 0.2, 1) both",
        "status-pulse": "status-pulse 2.4s ease-in-out infinite",
        "gauge-draw": "ring-draw 1.6s cubic-bezier(0.2, 0.8, 0.2, 1) both",
        "cell-in": "fade-up 0.4s cubic-bezier(0.2, 0.8, 0.2, 1) both",
      },
    },
  },
  plugins: [typography, containerQueries, animate],
};
