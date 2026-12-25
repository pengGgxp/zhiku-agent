import { useEffect, useRef, useState, type CSSProperties, type ComponentProps } from "react";
import type { LucideIcon } from "lucide-react";
import { Tooltip } from "../../components/ui/tooltip";

export function IconAction({ label, icon: Icon, shortcut, side = "bottom", children, ...props }:
  ComponentProps<"button"> & { label: string; icon: LucideIcon; shortcut?: string; side?: "top" | "right" | "bottom" }) {
  return <Tooltip content={shortcut ? `${label} · ${shortcut}` : label} side={side}>
    <button type="button" aria-label={label} {...props}><Icon size={18} />{children}</button>
  </Tooltip>;
}

function useDraft() {
  const [draft, edit] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // 在弹窗处理 Esc 前取消当前字段的草稿。
    function cancel(e: KeyboardEvent) {
      if (e.key !== "Escape" || e.target !== input.current) return;
      e.stopPropagation();
      edit(undefined);
      input.current?.select();
    }
    window.addEventListener("keydown", cancel, true);
    return () => window.removeEventListener("keydown", cancel, true);
  }, []);
  return { draft, edit, input };
}

type SliderProps = {
  label: string; min: number; max: number; value: number; unit?: string;
  change: (value: number) => void; commit?: () => void;
};

export function Slider({ label, min, max, value, unit, change, commit }: SliderProps) {
  const dragging = useRef(false);
  const { draft, edit, input } = useDraft();
  return <div className="editor-slider">
    <div className="editor-row">
      <label>{label}<input ref={input} type="number" aria-label={`${label}数值`} min={min} max={max}
        value={draft ?? value} onFocus={e => e.target.select()} onChange={e => edit(e.target.value)}
        onKeyDown={e => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
        onBlur={() => {
          if (draft) { change(Math.max(min, Math.min(max, Math.round(Number(draft))))); commit?.(); }
          edit(undefined);
        }} /></label><span>{unit}</span>
    </div>
    <input type="range" aria-label={label} min={min} max={max} value={value}
      style={{ "--pct": `${100 * (value - min) / (max - min)}%` } as CSSProperties}
      onChange={e => { change(+e.target.value); if (!dragging.current) commit?.(); }}
      onPointerDown={e => { dragging.current = true; e.currentTarget.setPointerCapture(e.pointerId); }}
      onLostPointerCapture={() => { dragging.current = false; commit?.(); }} />
  </div>;
}

const colors = ["#FFFFFF", "#C2C3C6", "#29292C", "#F68A75", "#FFE4B5", "#A5D4BC", "#9BBBE1", "#CDAFE6"];

export function Palette({ value, change }: { value: string; change: (hex: string) => void }) {
  const { draft, edit, input } = useDraft();
  return <>
    <div className="editor-row">颜色
      <div className="editor-chip" style={{ background: value }}>
        <input aria-label="选择颜色" type="color" value={value} onChange={e => change(e.target.value)} />
      </div>
      <input ref={input} aria-label="色值" maxLength={7} value={draft ?? value.toUpperCase()}
        onChange={e => edit(e.target.value)} onKeyDown={e => {
          if (e.key === "Enter") e.currentTarget.blur();
        }} onBlur={() => {
          if (draft && /^#?[a-f\d]{6}$/i.test(draft)) change("#" + draft.slice(-6));
          edit(undefined);
        }} />
    </div>
    <div className="editor-swatches">{colors.map(hex =>
      <button key={hex} aria-label={hex} aria-pressed={value.toUpperCase() === hex} onClick={() => change(hex)}>
        <b style={{ background: hex }} />
      </button>)}</div>
  </>;
}
