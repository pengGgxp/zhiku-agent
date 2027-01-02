"use client";

import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { WorkMention, WorkReference } from "./work-reference";
import { closeTab, openTab, readScene, saveScene, type Layout, type WorkIdentity } from "./work-scene";
import { ChevronDown, ChevronUp, Maximize2, Minimize2, MessageCircle, PanelRightOpen, PanelRightClose, Plus, X } from "lucide-react";
import { Tooltip } from "../../components/ui/tooltip";
import "./work-surface.css";

export type WorkspaceWork = {
  kind: string;
  id: string;
  title: string;
  editor: ReactNode;
  keepMounted?: boolean;
  icon?: ReactNode;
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
  const open = useCallback((work: WorkspaceWork, replace?: WorkIdentity) => {
    setEntry(old => {
      const idx = replace ? old.scene.tabs.findIndex(t => t.kind === replace.kind && t.id === replace.id) : -1;
      const next = openTab(idx < 0 ? old.scene : closeTab(old.scene, idx), work);
      const tabs = next.tabs.map((tab, index) => index === next.active ? { ...tab, editor: work.editor } : tab);
      return { ...old, scene: { ...next, tabs, layout: !old.scene.tabs.length ? "split" : next.layout } };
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
    show(layout: Layout, expanded = false, ratio?: number) {
      setEntry(old => ({ ...old, scene: { ...old.scene, layout, expanded, ratio: ratio ?? old.scene.ratio,
        previous: layout === "chat" ? (old.scene.layout === "split" ? "split" : "floating") : old.scene.previous } }));
    },
  };
}

type Surface = ReturnType<typeof useWorkSurface> & { change?: WorkReference; taskId?: string; embedded?: boolean;
  mention: (value: WorkMention, text?: string) => void };
const WorkContext = createContext<Surface | null>(null);
export function useWorkspaceWork() { return useContext(WorkContext); }

export function WorkSurface({ surface, children, starting, running, newTab }: {
  surface: Surface; children: ReactNode; starting: boolean; running: boolean; newTab: () => void;
}) {
  const { work, layout, expanded, show } = surface;
  const chat = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (layout === "chat") root.current?.querySelectorAll<HTMLMediaElement>(".work-editor audio").forEach(el => el.pause());
  }, [layout]);
  const [drag, setDrag] = useState<number>();
  const ratio = surface.ratio ?? .36;
  const full = layout === "floating" || layout === "hidden";
  const snap = drag !== undefined && drag < .14;
  function control(label: string, icon: ReactNode, action: () => void, className = "") {
    return <Tooltip content={label}><button className={className} type="button" aria-label={label} onClick={action}>{icon}</button></Tooltip>;
  }
  const key = work && JSON.stringify([work.kind, work.id]);
  const previous = useRef(key);
  useLayoutEffect(() => {
    if (previous.current === key) return;
    previous.current = key;
    if (key) {
      title.current?.focus({ preventScroll: true });
      title.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    else chat.current?.querySelector("textarea")?.focus({ preventScroll: true });
  }, [key]);
  function focusChat() {
    show("floating");
    requestAnimationFrame(() => chat.current?.querySelector("textarea")?.focus());
  }
  const toolbar = work && <nav className="work-toolbar" aria-label="工作台标签">
      <div className="work-tabs">
        {surface.tabs.map((tab, index) => <div key={`${tab.kind}:${tab.id}`} data-active={surface.active === index && layout !== "chat"}>
          <button ref={surface.active === index ? title : undefined} title={tab.title}
            aria-pressed={surface.active === index && layout !== "chat"} onClick={() => surface.select(index)}>
            {tab.icon}<span>{tab.title}</span></button>
          <button aria-label={`关闭 ${tab.title}`} onClick={() => surface.close(index)}><X size={14}/></button>
        </div>)}
      </div>
      {control("新建标签", <Plus size={17}/>, newTab)}
      {layout === "hidden" && control("显示对话", <MessageCircle size={16}/>, focusChat)}
      {control(full ? "退出完整视图" : "进入完整视图", full ? <Minimize2 size={16}/> : <Maximize2 size={16}/>,
        () => show(full ? "split" : "floating"), "work-layout")}
      {control("隐藏标签页", <PanelRightClose size={17}/>, () => {
        show("chat"); requestAnimationFrame(() => chat.current?.querySelector("textarea")?.focus());
      })}
    </nav>;
  return <WorkContext.Provider value={surface}>
    {work && layout === "chat" && <div className="work-resume">{control("显示标签页", <PanelRightOpen size={18}/>, () => show(surface.previous ?? "split"))}</div>}
    <div ref={root} className={work && layout !== "chat" ? "work-surface" : "work-passthrough"}
      style={{ "--chat-width": `${100 * (drag ?? ratio)}%` } as React.CSSProperties}
      data-layout={drag === undefined ? layout : snap ? "floating" : "split"} data-expanded={expanded}>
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
      {work && layout !== "chat" && <div className="work-divider" role="separator" aria-orientation="vertical"
        aria-label="调整对话与作品宽度" aria-valuenow={full ? 0 : Math.round(ratio * 100)}
        tabIndex={0} data-drag={drag !== undefined} data-snap={snap}
        onPointerDown={e => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={e => {
          if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
          const rect = root.current!.getBoundingClientRect();
          const x = e.clientX - rect.left;
          setDrag(x < (full ? 48 : 112) ? 0 : Math.min(rect.width - 410, Math.max(320, x)) / rect.width);
        }}
        onPointerUp={() => {
          if (drag !== undefined) show(snap ? "floating" : "split", false, snap ? undefined : drag);
          setDrag(undefined);
        }}
        onLostPointerCapture={() => setDrag(undefined)}
        onKeyDown={e => {
          if (!["ArrowLeft","ArrowRight","Home","End"].includes(e.key)) return;
          e.preventDefault();
          const width = root.current!.clientWidth;
          if (e.key === "Home" || (e.key === "ArrowLeft" && ratio * width <= 321)) show("floating");
          else show("split", false, full ? ratio : Math.max(320 / width, Math.min(1 - 410 / width,
            e.key === "End" ? 1 : ratio + (e.key === "ArrowLeft" ? -.05 : .05))));
        }}/>}
      {work && <section className="work-editor" hidden={layout === "chat"} aria-label={work.title}>
        {layout !== "chat" && toolbar}
        {surface.tabs.map((tab, index) => index === surface.active || tab.keepMounted ?
          <div key={JSON.stringify([tab.kind, tab.id])} hidden={index !== surface.active} className="work-body">
            {tab.editor}
          </div> : null)}
      </section>}
    </div>
  </WorkContext.Provider>;
}
