import { useRef, useState, type PointerEvent } from "react";

export function useMarquee(selected: Set<string>, select: (paths: Set<string>) => void) {
  const origin = useRef<{ x: number; y: number; id: number; keep: Set<string> } | null>(null);
  const [box, setBox] = useState<React.CSSProperties>();
  const dragged = useRef(false);
  function finish() {
    origin.current = null;
    setBox(undefined);
  }
  return { box, handlers: {
    onPointerDown(event: PointerEvent<HTMLElement>) {
      dragged.current = false;
      if (event.pointerType !== "mouse" || event.button !== 0 ||
          (event.target as HTMLElement).closest("button,input,.resource-item-selected,.workspace-list-heading")) return;
      origin.current = { x: event.clientX, y: event.clientY, id: event.pointerId,
        keep: event.ctrlKey || event.metaKey || event.shiftKey ? selected : new Set() };
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const start = origin.current;
      if (!start || start.id !== event.pointerId || event.buttons !== 1) return;
      const width = Math.abs(event.clientX - start.x), height = Math.abs(event.clientY - start.y);
      if (!dragged.current && width + height < 6) return;
      const panel = event.currentTarget;
      panel.setPointerCapture(event.pointerId);
      dragged.current = true;
      const left = Math.min(start.x, event.clientX), top = Math.min(start.y, event.clientY);
      setBox({ left, top, width, height });
      const paths = new Set(start.keep);
      panel.querySelectorAll<HTMLElement>("[data-resource-path]").forEach(row => {
        const rect = row.getBoundingClientRect();
        if (rect.right >= left && rect.left <= left + width && rect.bottom >= top && rect.top <= top + height)
          paths.add(row.dataset.resourcePath!);
      });
      select(paths);
    },
    onPointerUp: finish, onPointerCancel: finish, onLostPointerCapture: finish,
    onClickCapture(event: React.MouseEvent<HTMLElement>) {
      if (dragged.current && event.detail) { event.stopPropagation(); dragged.current = false; }
      else if (event.target === event.currentTarget) select(new Set());
    },
  } };
}
