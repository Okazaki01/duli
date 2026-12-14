import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Pause, Play, RotateCcw } from "lucide-react";
import type { TraceRecord } from "../../shared/harness-trace";
import { useMotionEnabled } from "./motion";

export default function TracePlayback({
  rows,
  first,
  end,
  selected,
  onSelect,
  cursor,
}: {
  rows: TraceRecord[];
  first: number;
  end: number;
  selected: string | null;
  onSelect: (id: string) => void;
  cursor: RefObject<HTMLSpanElement | null>;
}) {
  const motion = useMotionEnabled(),
    range = end - first;
  const samples = useMemo(
    () =>
      rows
        .filter((r) => r.at && r.timestampQuality === "recorded")
        .map((r) => ({ id: r.id, at: Date.parse(r.at!) - first }))
        .sort((a, b) => a.at - b.at),
    [rows, first],
  );
  const elapsed = useRef(0),
    issued = useRef<string | null>(null),
    selector = useRef(onSelect);
  const [running, setRunning] = useState(false),
    [label, setLabel] = useState(0),
    [generation, restartClock] = useState(0);
  selector.current = onSelect;
  const speed = Math.max(1, range / 16000);
  useEffect(() => {
    setRunning(false);
    elapsed.current = 0;
    setLabel(0);
    issued.current = null;
    if (cursor.current) cursor.current.hidden = true;
  }, [samples, end, cursor]);
  useEffect(() => {
    if (selected === issued.current) return;
    setRunning(false);
    const item = samples.find((s) => s.id === selected);
    if (item) {
      elapsed.current = item.at;
      setLabel(item.at);
    }
    if (cursor.current) {
      cursor.current.hidden = !item;
      cursor.current.style.left = `${(100 * elapsed.current) / range}%`;
    }
  }, [selected, samples, range, cursor]);
  useEffect(() => {
    if (!motion) {
      setRunning(false);
      return;
    }
    if (!running) return;
    let frame = 0,
      prevLabel = -Infinity,
      index = 0;
    const initial = elapsed.current,
      start = performance.now();
    const tick = (now: number) => {
      const value = Math.min(range, initial + (now - start) * speed);
      elapsed.current = value;
      while (index + 1 < samples.length && samples[index + 1].at <= value)
        index++;
      if (samples[index] && issued.current !== samples[index].id) {
        issued.current = samples[index].id;
        selector.current(issued.current);
      }
      if (cursor.current) {
        cursor.current.hidden = false;
        cursor.current.style.left = `${(100 * value) / range}%`;
      }
      if (now - prevLabel >= 90 || value === range) {
        prevLabel = now;
        setLabel(value);
      }
      if (value < range) frame = requestAnimationFrame(tick);
      else setRunning(false);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [running, motion, range, samples, speed, cursor, generation]);
  useEffect(() => {
    const marker = cursor.current;
    return () => {
      if (marker) marker.hidden = true;
    };
  }, [cursor]);
  const restart = () => {
    elapsed.current = 0;
    issued.current = null;
    setLabel(0);
    restartClock((value) => value + 1);
    setRunning(true);
  };
  return (
    <div className="live-replay" role="group" aria-label="已记录轨迹回放">
      <span>轨迹回放</span>
      <time>
        {(label / 1000).toFixed(1)} / {(range / 1000).toFixed(1)} 秒
      </time>
      {speed > 1 && <small>约 {speed.toFixed(1)} 倍速</small>}
      <button
        type="button"
        aria-label={running ? "暂停回放" : "播放已记录轨迹"}
        disabled={!motion}
        onClick={() => {
          if (!running && elapsed.current >= range) elapsed.current = 0;
          setRunning(!running);
        }}
      >
        {running ? <Pause size={13} /> : <Play size={13} />}
      </button>
      <button
        type="button"
        aria-label="从头回放"
        disabled={!motion}
        onClick={restart}
      >
        <RotateCcw size={13} />
      </button>
    </div>
  );
}
