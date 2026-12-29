"use client";

import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { WorkReference } from "./work-reference";
import { ChevronDown, ChevronUp, Maximize2, MessageCircle, PanelsTopLeft, X } from "lucide-react";
import "./work-surface.css";

export type WorkspaceWork = {
  kind: string;
  id: string;
  title: string;
  editor: ReactNode;
};

type Layout = "split" | "floating" | "hidden";
type Entry = { scope: string; work: WorkspaceWork; layout: Layout; expanded: boolean; reference?: WorkReference };

// 首次发送只改变会话标识，不重新装载独立创作中的编辑器。
export function useWorkSurface(scope: string, initialWork?: WorkspaceWork) {
  const [entry, setEntry] = useState<Entry | null>(() => initialWork
    ? { scope, work: initialWork, layout: "hidden", expanded: false } : null);
  const adopted = useRef<string | null>(null);
  const active = entry && (entry.scope === scope || adopted.current === scope) ? entry : null;
  useLayoutEffect(() => {
    if (adopted.current === scope) {
      adopted.current = null;
      setEntry(old => old && { ...old, scope });
    } else if (entry && entry.scope !== scope) {
      adopted.current = null;
      setEntry(null);
    }
  }, [scope, entry]);

  const publish = useCallback((reference: WorkReference | undefined, title?: string) => {
    setEntry(old => old && (!reference || (old.work.id === reference.work_id && old.work.kind === reference.kind))
      ? { ...old, reference, work: title && title !== old.work.title ? { ...old.work, title } : old.work } : old);
  }, []);
  return {
    publish,
    reference: active?.reference,
    work: active?.work,
    layout: active?.layout,
    expanded: active?.expanded,
    adopt(nextScope: string) { if (active) adopted.current = nextScope; },
    open(work: WorkspaceWork) {
      setEntry({ scope, work, layout: "split", expanded: false });
    },
    close() { adopted.current = null; setEntry(null); },
    show(layout: Layout, expanded = false) {
      setEntry(old => old && { ...old, layout, expanded });
    },
  };
}

type Surface = ReturnType<typeof useWorkSurface> & { change?: WorkReference; taskId?: string; embedded?: boolean };
const WorkContext = createContext<Surface | null>(null);
export function useWorkspaceWork() { return useContext(WorkContext); }

export function WorkSurface({ surface, children, starting, running }: {
  surface: Surface; children: ReactNode; starting: boolean; running: boolean;
}) {
  const { work, layout, expanded, show } = surface;
  const chat = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const key = work && JSON.stringify([work.kind, work.id]);
  const previous = useRef(key);
  useLayoutEffect(() => {
    if (previous.current === key) return;
    previous.current = key;
    if (key) title.current?.focus({ preventScroll: true });
    else chat.current?.querySelector("textarea")?.focus({ preventScroll: true });
  }, [key]);
  function focusChat() {
    show("floating");
    requestAnimationFrame(() => chat.current?.querySelector("textarea")?.focus());
  }
  return <WorkContext.Provider value={surface}>
    <div className={work ? "work-surface" : "work-passthrough"} data-layout={layout} data-expanded={expanded}>
      <div ref={chat} className={`chat-main${starting && !work ? " chat-start" : ""}`}>
        {work && <div className="work-chat-tools">
          <button type="button" aria-expanded={expanded} onClick={() => show("floating", !expanded)}>
            {expanded ? <ChevronDown size={16}/> : <ChevronUp size={16}/>}
            {expanded ? "收起消息" : "展开消息"}
          </button>
          {!running && <button type="button" aria-label="收起对话" onClick={() => {
            show("hidden");
            title.current?.focus({ preventScroll: true });
          }}><X size={16}/></button>}
        </div>}
        {children}
      </div>
      {work && <section key={key} className="work-editor" aria-label={work.title}>
        <div className="work-toolbar">
          <h2 ref={title} tabIndex={-1}>{work.title}</h2>
          {layout === "hidden" && <button type="button" onClick={focusChat}>
            <MessageCircle size={16}/>询问 Agent</button>}
          <button className="work-layout" type="button" onClick={() => show(layout === "split" ? "floating" : "split")}>
            {layout === "split" ? <><Maximize2 size={16}/>全屏</> : <><PanelsTopLeft size={16}/>分栏</>}
          </button>
          <button type="button" onClick={surface.close}><X size={16}/>返回对话</button>
        </div>
        <div className="work-body">{work.editor}</div>
      </section>}
    </div>
  </WorkContext.Provider>;
}
