"use client";

import { useEffect, useId, useRef, type ReactNode } from "react";
import { Check, ChevronDown } from "lucide-react";
import type { FilterMenuOption } from "./filter-menu";

// 使用原生浮层，外部点击直接传递给下一个控件，不锁定工作台。
export function ChoiceMenu({ label, value, options, onChange, icon, width = 172, actionId, disabled, triggerClass, iconOnly, returnFocus, placeholder }: {
  returnFocus?: (trigger: HTMLElement) => HTMLElement | null;
  triggerClass: string; iconOnly?: boolean;
  label: string; value: string; options: (FilterMenuOption & { content?: ReactNode })[]; onChange: (value: string) => void;
  placeholder?: string;
  icon?: ReactNode; width?: number; actionId?: string; disabled?: boolean;
}) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const listeners = useRef<AbortController | null>(null);
  useEffect(() => () => listeners.current?.abort(), []);
  if (!options.length) return null;
  const current = options.find(item => item.value === value) ?? (placeholder ? { label: placeholder } : options[0]);
  return <>
    <button type="button" id={actionId} disabled={disabled} className={triggerClass} popoverTarget={id} aria-haspopup={actionId ? "menu" : "listbox"}
      aria-label={actionId ? label : `${label}：${current.label}`} title={iconOnly ? `${label}：${current.label}` : label}
      onKeyDown={e => {
        if (["ArrowDown", "ArrowUp"].includes(e.key)) { e.preventDefault(); e.currentTarget.click(); }
      }}
      onClick={e => {
        const trigger = e.currentTarget;
        const list = menu.current!;
        if (list.matches(":popover-open")) return;
        const position = () => {
          const rect = trigger.getBoundingClientRect();
          const below = innerHeight - rect.bottom - 12;
          const above = rect.top - 12;
          const up = below < list.scrollHeight && above > below;
          list.style.maxHeight = `${Math.min(340, up ? above : below)}px`;
          list.style.left = `${Math.max(8, Math.min(rect.left, innerWidth - list.offsetWidth - 8))}px`;
          list.style.top = `${up ? rect.top - list.offsetHeight - 5 : rect.bottom + 5}px`;
        };
        // 在下一次按键前完成定位与聚焦；等待默认的 popover 打开动作。
        requestAnimationFrame(() => {
          if (!list.matches(":popover-open")) return;
          position();
          const selected = list.querySelector<HTMLElement>('[aria-selected="true"]') ?? list.querySelector("button");
          selected?.focus({preventScroll:true});
          if (selected) list.scrollTop = selected.offsetTop - list.clientHeight / 2;
          const controller = new AbortController();
          listeners.current?.abort();
          listeners.current = controller;
          window.addEventListener("resize", position, {signal: controller.signal});
          window.addEventListener("scroll", position, {capture:true, signal:controller.signal});
          list.addEventListener("beforetoggle", () => controller.abort(), {once:true});
        });
      }}>{icon}{!iconOnly && <><span>{actionId ? label : current.label}</span>{!actionId && <ChevronDown size={13}/>}</>}</button>
    <div id={id} popover="auto" ref={menu} className="choice-menu" style={{width}} role={actionId ? "menu" : "listbox"} aria-label={label}
      onKeyDown={e => {
        const rows = Array.from(e.currentTarget.querySelectorAll("button"));
        const index = rows.indexOf(e.target as HTMLButtonElement);
        const next = ({ArrowDown:index+1, ArrowUp:index-1, Home:0, End:rows.length-1} as Record<string,number>)[e.key];
        if (typeof next === "number") { e.preventDefault(); rows[(next+rows.length)%rows.length].focus(); }
        if (e.key === "Escape" || e.key === "Tab") {
          if (e.key === "Escape") e.preventDefault();
          e.currentTarget.hidePopover();
          (e.currentTarget.previousElementSibling as HTMLButtonElement)?.focus({preventScroll:true});
        }
      }}>
      {options.map(item => <button key={item.value} type="button" role={actionId ? "menuitem" : "option"} tabIndex={-1}
        aria-selected={actionId ? undefined : !!value && value === item.value} onClick={e => {
          const trigger = menu.current?.previousElementSibling as HTMLButtonElement;
          menu.current?.hidePopover();
          onChange(item.value);
          if (!actionId) (returnFocus?.(trigger) ?? trigger).focus({preventScroll:true});
        }}>{item.content ?? item.label}{value && value === item.value && <Check size={15}/>}</button>)}
    </div>
  </>;
}
