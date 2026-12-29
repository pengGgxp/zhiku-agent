"use client";

import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { WorkMention, WorkReference } from "./work-reference";
import { closeTab, openTab, readScene, saveScene, type Layout, type WorkIdentity } from "./work-scene";
import { ChevronDown, ChevronUp, Maximize2, MessageCircle, PanelsTopLeft, PanelRightClose, X } from "lucide-react";
import "./work-surface.css";

export type WorkspaceWork = {
  kind: string;
  id: string;
  title: string;
  editor: ReactNode;
};

export function useWorkSurface(scope: string, storageKey: string, resolve: (item: WorkIdentity) => WorkspaceWork | undefined) {
  const [entry, setEntry] = useState(() => ({ scope, scene: readScene(storageKey, resolve) }));
  const adopted = useRef<string | null>(null);
  const scene = entry.scene;
  useLayoutEffect(() => {
    if (entry.scope !== scope) {
      const next = adopted.current === scope ? scene : readScene(storageKey, resolve);
      adopted.current = null;
      setEntry({ scope, scene: next });
    } else {
      saveScene(storageKey, scene);
    }
  }, [scope, storageKey, entry]);

  const publishTitle = useCallback((kind: string, id: string, title: string) => {
    setEntry(old => {
      const tabs = old.scene.tabs.map(tab => tab.kind === kind && tab.id === id ? { ...tab, title } : tab);
      return { ...old, scene: { ...old.scene, tabs } };
    });
  }, []);
  const open = useCallback((work: WorkspaceWork) => {
    setEntry(old => {
      const next = openTab(old.scene, work);
      const tabs = next.tabs.map((tab, index) => index === next.active ? { ...tab, editor: work.editor } : tab);
      return { ...old, scene: { ...next, tabs, layout: "split" } };
    });
  }, []);
  return {
    publishTitle, open, ...scene,
    work: scene.tabs[scene.active],
    adopt(nextScope: string) { adopted.current = nextScope; },
    select(index: number) {
      setEntry(old => ({ ...old, scene: { ...old.scene, active: index,
        layout: old.scene.layout === "chat" ? "split" : old.scene.layout } }));
    },
    close(index: number) { setEntry(old => ({ ...old, scene: closeTab(old.scene, index) })); },
    show(layout: Layout, expanded = false) {
      setEntry(old => ({ ...old, scene: { ...old.scene, layout, expanded } }));
    },
  };
}

type Surface = ReturnType<typeof useWorkSurface> & { change?: WorkReference; taskId?: string; embedded?: boolean;
  mention: (value: WorkMention) => void };
const WorkContext = createContext<Surface | null>(null);
export function useWorkspaceWork() { return useContext(WorkContext); }

export function WorkSurface({ surface, children, starting, running }: {
  surface: Surface; children: ReactNode; starting: boolean; running: boolean;
}) {
  const { work, layout, expanded, show } = surface;
  const chat = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLButtonElement>(null);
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
  const toolbar = work && <nav className="work-toolbar" aria-label="工作台标签">
      <button aria-label="专注对话" title="专注对话" aria-pressed={layout === "chat"} onClick={() => {
        show("chat"); requestAnimationFrame(() => chat.current?.querySelector("textarea")?.focus());
      }}><PanelRightClose size={16}/></button>
      <div className="work-tabs">
        {surface.tabs.map((tab, index) => <div key={`${tab.kind}:${tab.id}`} data-active={surface.active === index && layout !== "chat"}>
          <button ref={surface.active === index ? title : undefined} title={tab.title}
            aria-pressed={surface.active === index && layout !== "chat"} onClick={() => surface.select(index)}>
            <span>{tab.title}</span></button>
          <button aria-label={`关闭 ${tab.title}`} onClick={() => surface.close(index)}><X size={14}/></button>
        </div>)}
      </div>
      {layout === "hidden" && <button type="button" onClick={focusChat}><MessageCircle size={16}/>对话</button>}
      {layout !== "chat" && <button className="work-layout" type="button" onClick={() => show(layout === "split" ? "floating" : "split")}>
        {layout === "split" ? <><Maximize2 size={16}/>全屏</> : <><PanelsTopLeft size={16}/>分栏</>}
      </button>}
    </nav>;
  return <WorkContext.Provider value={surface}>
    {layout === "chat" && toolbar}
    <div className={work && layout !== "chat" ? "work-surface" : "work-passthrough"} data-layout={layout} data-expanded={expanded}>
      <div ref={chat} className={`chat-main${starting && (!work || layout === "chat") ? " chat-start" : ""}`}>
        {work && layout !== "chat" && <div className="work-chat-tools">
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
      {work && <section key={key} className="work-editor" hidden={layout === "chat"} aria-label={work.title}>
        {layout !== "chat" && toolbar}
        <div className="work-body">{work.editor}</div>
      </section>}
    </div>
  </WorkContext.Provider>;
}
