import { useRef, useState, type CSSProperties } from "react";

// Default, minimum and maximum widths in CSS pixels. All groups share one layout.
const ranges = {
  groups: [220, 148, 440],
  current: [90, 74, 200],
  name: [238, 100, 960],
  address: [280, 124, 1200],
  latency: [116, 98, 340],
  speed: [116, 96, 340],
} as const;
type Column = keyof typeof ranges;
const storageKey = (key: Column) => "gungun.nodes.width." + key;
function clamp(key: Column, value: number) {
  const [fallback, min, max] = ranges[key];
  return Number.isFinite(value)
    ? Math.round(Math.max(min, Math.min(max, value)))
    : fallback;
}
function initialWidth(key: Column) {
  try {
    return clamp(
      key,
      Number(localStorage.getItem(storageKey(key)) ?? ranges[key][0]),
    );
  } catch {
    return ranges[key][0];
  }
}

export function useNodeWidths() {
  const [style] = useState(
    () =>
      Object.fromEntries(
        (Object.keys(ranges) as Column[]).map((key) => [
          "--nodes-" + key,
          initialWidth(key) + "px",
        ]),
      ) as CSSProperties,
  );
  const drag = useRef<{ key: Column; x: number; start: number } | null>(null);

  function handle(key: Column, label: string) {
    const [fallback, min, max] = ranges[key];
    const property = "--nodes-" + key;
    const read = (el: HTMLElement) =>
      parseFloat(getComputedStyle(el).getPropertyValue(property));
    // Update only the layout during a drag, without rendering every node on each move.
    const apply = (el: HTMLElement, value: number, save = true) => {
      const width = clamp(key, value);
      el.closest<HTMLElement>(".nodes-layout")?.style.setProperty(
        property,
        width + "px",
      );
      el.setAttribute("aria-valuenow", String(width));
      if (save) {
        try {
          localStorage.setItem(storageKey(key), String(width));
        } catch {
          // The layout is still usable when persistent storage is disabled.
        }
      }
    };
    return (
      <span
        role="separator"
        aria-label={label + "宽度"}
        aria-orientation="vertical"
        aria-valuemin={min}
        aria-valuemax={max}
        ref={(el) => {
          if (el) el.setAttribute("aria-valuenow", String(read(el)));
        }}
        tabIndex={0}
        title="拖动或按左右键调整宽度，双击恢复默认"
        className="nodes-resizer"
        onPointerDown={(e) => {
          if (!e.isPrimary || e.button !== 0) return;
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { key, x: e.clientX, start: read(e.currentTarget) };
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (d?.key === key && e.currentTarget.hasPointerCapture(e.pointerId))
            apply(e.currentTarget, d.start + e.clientX - d.x, false);
        }}
        onLostPointerCapture={(e) => {
          if (drag.current?.key !== key) return;
          drag.current = null;
          apply(e.currentTarget, read(e.currentTarget));
        }}
        onDoubleClick={(e) => apply(e.currentTarget, fallback)}
        onKeyDown={(e) => {
          if (!["ArrowLeft", "ArrowRight", "Home"].includes(e.key)) return;
          e.preventDefault();
          e.stopPropagation();
          const delta =
            (e.shiftKey ? 32 : 8) * (e.key === "ArrowLeft" ? -1 : 1);
          apply(
            e.currentTarget,
            e.key === "Home" ? fallback : read(e.currentTarget) + delta,
          );
        }}
      />
    );
  }
  return { style, handle };
}
