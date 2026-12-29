"use client";

import { createContext, useContext, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Dialog } from "../../components/ui/dialog";
import { WorkspaceSidebar } from "./workspace-sidebar";
import "./workspace.css";
import { useUiStore } from "./ui-store";
import type { WorkspaceScreen } from "./workspace-types";
import { usePathname, useRouter } from "next/navigation";
import { ConversationSearch } from "../chat/conversation-history";
import { SiteAnnouncementProvider } from "./site-announcement";
import { SuggestionProvider } from "../site/suggestion";

const NavigationSlot = createContext<HTMLDivElement | null>(null);
type InspectorMode = "text" | "preview";
type InspectorSlotValue = {
  target: HTMLDivElement | null;
  open: boolean;
  compact: boolean;
  width: number;
  mode: InspectorMode;
  setOpen: (open: boolean) => void;
  setMode: (mode: InspectorMode) => void;
  setWorkOpen: (open: boolean) => void;
};
const InspectorSlot = createContext<InspectorSlotValue | null>(null);

// Business modules own their navigation state; only its DOM is placed in the shared sidebar.
export function WorkspaceNavigation({ children }: { children: ReactNode }) {
  const target = useContext(NavigationSlot);
  return target ? createPortal(children, target) : null;
}

export function useWorkspaceInspector() {
  const value = useContext(InspectorSlot);
  if (!value) throw new Error("Workspace inspector must be used inside WorkspaceShell");
  return value;
}

export function WorkspaceInspector({ children }: { children: ReactNode }) {
  const { target } = useWorkspaceInspector();
  return target ? createPortal(children, target) : null;
}

export function WorkspaceShell({
  screen,
  children,
  libraries,
}: {
  screen: WorkspaceScreen;
  children: ReactNode;
  libraries?: { id: string; name: string }[];
}) {
  const router = useRouter();
  const searchOrigin = useUiStore(state => state.searchOrigin);
  const setSearchOrigin = useUiStore(state => state.setSearchOrigin);
  const sidebarOpen = useUiStore((state) => state.sidebarOpen);
  const setSidebarOpen = useUiStore((state) => state.setSidebarOpen);
  const collapsed = useUiStore(state => state.collapsed);
  const setCollapsed = useUiStore(state => state.setCollapsed);
  const [mobile, setMobile] = useState(false);
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  const [inspectorTarget, setInspectorTarget] = useState<HTMLDivElement | null>(null);
  const [narrowInspector, setCompactInspector] = useState(false);
  const [workOpen, setWorkOpen] = useState(false);
  const compactInspector = narrowInspector || workOpen;
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorWidth, setInspectorWidth] = useState(420);
  const [inspectorMode, setInspectorMode] = useState<InspectorMode>("text");
  const resizeStart = useRef<{ pointerId: number; x: number; width: number } | null>(null);
  const pathname = usePathname();
  useEffect(() => () => setSearchOrigin(null), [pathname, setSearchOrigin]);
  useEffect(() => { setSidebarOpen(false); }, [pathname, setSidebarOpen]);
  useEffect(() => {
    const query = window.matchMedia("(max-width: 760px)");
    const update = () => { setMobile(query.matches); setSidebarOpen(false); };
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, [setSidebarOpen]);
  useEffect(() => {
    const query = window.matchMedia("(max-width: 1100px)");
    const update = () => setCompactInspector(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  useEffect(() => {
    try { setCollapsed(localStorage.getItem("youpu-sidebar-hidden") === "true"); } catch { /* 使用默认布局。 */ }
    function shortcut(event: KeyboardEvent) {
      const key = event.key.toLowerCase();
      if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.shiftKey ||
          !(event.ctrlKey || event.metaKey) || (key !== "b" && key !== "k") ||
          document.querySelector('[role="dialog"]:not(.modal-side-panel), :popover-open') ||
          (event.target instanceof HTMLElement && event.target.isContentEditable)) return;
      event.preventDefault();
      if (key === "k") {
        setSearchOrigin(document.activeElement instanceof HTMLElement ? document.activeElement : document.body);
        return;
      }
      if (window.matchMedia("(max-width: 760px)").matches) setSidebarOpen(true);
      else {
        const inSidebar = document.activeElement?.closest(".workspace-sidebar");
        setCollapsed(!useUiStore.getState().collapsed);
        if (inSidebar) requestAnimationFrame(() => document.querySelector<HTMLElement>("[data-expand-sidebar]")?.focus());
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [setCollapsed, setSidebarOpen, setSearchOrigin]);
  useEffect(() => {
    if (screen !== "chat") setInspectorOpen(false);
  }, [screen]);
  useEffect(() => {
    const key = "zhiku-chat-inspector-width-text";
    const saved = Number(window.localStorage.getItem(key));
    setInspectorWidth(Number.isFinite(saved) && saved >= 320 ? saved : 420);
  }, []);
  function inspectorWidthMaximum() {
    if (typeof window === "undefined") return 900;
    const sidebarWidth = mobile || collapsed ? 0 : 224;
    return Math.round(Math.max(320, Math.min(window.innerWidth * 0.55, window.innerWidth - sidebarWidth - 420)));
  }
  function clampInspectorWidth(value: number) {
    const maximum = inspectorWidthMaximum();
    return Math.round(Math.max(320, Math.min(value, maximum)));
  }
  function saveInspectorWidth(value: number, mode = inspectorMode) {
    setInspectorWidth(value);
    window.localStorage.setItem(`zhiku-chat-inspector-width-${mode}`, String(value));
  }
  function changeInspectorMode(mode: InspectorMode) {
    setInspectorMode(mode);
    const fallback = mode === "preview" ? 560 : 420;
    const saved = Number(window.localStorage.getItem(`zhiku-chat-inspector-width-${mode}`));
    setInspectorWidth(clampInspectorWidth(Number.isFinite(saved) && saved >= 320 ? saved : fallback));
  }
  function resizeInspector(event: ReactPointerEvent<HTMLDivElement>) {
    const start = resizeStart.current;
    if (!start || start.pointerId !== event.pointerId) return;
    setInspectorWidth(clampInspectorWidth(start.width + start.x - event.clientX));
  }
  function finishInspectorResize(event: ReactPointerEvent<HTMLDivElement>) {
    const start = resizeStart.current;
    if (!start || start.pointerId !== event.pointerId) return;
    resizeStart.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
    const width = clampInspectorWidth(start.width + start.x - event.clientX);
    saveInspectorWidth(width);
  }
  function startInspectorResize(event: ReactPointerEvent<HTMLDivElement>) {
    if (compactInspector || !inspectorOpen) return;
    event.preventDefault();
    resizeStart.current = { pointerId: event.pointerId, x: event.clientX, width: inspectorWidth };
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function resetInspectorWidth() {
    const fallback = inspectorMode === "preview" ? 560 : 420;
    window.localStorage.removeItem(`zhiku-chat-inspector-width-${inspectorMode}`);
    setInspectorWidth(clampInspectorWidth(fallback));
  }
  function handleInspectorResizeKey(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) event.preventDefault();
    if (event.key === "ArrowLeft") saveInspectorWidth(clampInspectorWidth(inspectorWidth + 16));
    if (event.key === "ArrowRight") saveInspectorWidth(clampInspectorWidth(inspectorWidth - 16));
    if (event.key === "Home") saveInspectorWidth(320);
    if (event.key === "End") saveInspectorWidth(clampInspectorWidth(window.innerWidth));
  }
  const navigation = <WorkspaceSidebar screen={screen} mobile={mobile} onNavigate={() => setSidebarOpen(false)}
    navigationTargetRef={setTarget} />;
  return <SiteAnnouncementProvider><SuggestionProvider>
    <NavigationSlot.Provider value={target}>
      <InspectorSlot.Provider value={{
        target: inspectorTarget,
        open: inspectorOpen,
        compact: compactInspector,
        width: inspectorWidth,
        mode: inspectorMode,
        setOpen: setInspectorOpen,
        setMode: changeInspectorMode,
        setWorkOpen,
      }}>
        <div className={`workspace${collapsed ? " workspace-collapsed" : ""}${screen === "chat" ? " workspace-chat" : ""}${screen === "chat" && inspectorOpen && !compactInspector ? " workspace-chat-inspector-open" : ""}`}
          style={screen === "chat" ? { "--chat-inspector-width": `min(${inspectorWidth}px, 55vw, calc(100vw - var(--sidebar-space) - 420px))` } as CSSProperties : undefined}>
          {!mobile && navigation}
          <main className="main" tabIndex={-1}>{children}</main>
          {screen === "chat" && !compactInspector && (
            <aside className="workspace-inspector-host" aria-label="对话详情" hidden={!inspectorOpen}>
              <div className="workspace-inspector-resizer" role="separator" aria-orientation="vertical"
                aria-label="调整右侧栏宽度" aria-valuemin={320} aria-valuemax={inspectorWidthMaximum()}
                aria-valuenow={inspectorWidth} tabIndex={0} onPointerDown={startInspectorResize}
                onPointerMove={resizeInspector} onPointerUp={finishInspectorResize} onPointerCancel={finishInspectorResize}
                onDoubleClick={resetInspectorWidth} onKeyDown={handleInspectorResizeKey} />
              <div className="workspace-inspector-target" ref={setInspectorTarget} />
            </aside>
          )}
        </div>
        {((screen === "chat" && compactInspector) || workOpen || screen === "knowledge" || screen === "files") && inspectorOpen && (
          <Dialog title="对话详情" fullScreen onClose={() => setInspectorOpen(false)}>
            <div className="workspace-inspector-mobile-target" ref={setInspectorTarget} />
          </Dialog>
        )}
        {mobile && sidebarOpen && <Dialog title="工作空间导航" sidePanel
          onClose={() => setSidebarOpen(false)} restoreFocusSelector="[data-workspace-menu]">
          {navigation}
        </Dialog>}
        {searchOrigin && <ConversationSearch libraries={libraries} onClose={() => {
          setSearchOrigin(null);
          requestAnimationFrame(() => {
            const target = searchOrigin !== document.body && searchOrigin.getClientRects().length
              ? searchOrigin : document.querySelector<HTMLElement>(".workspace > main");
            target?.focus({ preventScroll: true });
          });
        }}
          onSelect={(id, message) => {
            setSearchOrigin(null);
            setSidebarOpen(false);
            const params = new URLSearchParams({ conversation: id });
            if (message) params.set("message", message);
            router.push(`/?${params}`, { scroll: false });
          }} />}
      </InspectorSlot.Provider>
    </NavigationSlot.Provider>
  </SuggestionProvider></SiteAnnouncementProvider>;
}
