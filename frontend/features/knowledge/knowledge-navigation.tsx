"use client";

import {
  ArrowLeft, ChevronDown,
  BookOpen,
  Plus,
} from "lucide-react";
import { SearchInput } from "../../components/ui/search-input";
import { useId, useMemo, useRef } from "react";
import type {
  KnowledgeBase,
  WorkspaceScreen,
} from "../workspace/workspace-types";

export function KnowledgeNavigation({
  screen,
  selected,
  filteredLibraries,
  librarySearch,
  libraryLoading,
  canEdit,
  onCatalog,
  onLibrarySearchChange,
  onOpenLibrary,
  onCreateLibrary,
}: {
  screen: WorkspaceScreen;
  selected?: KnowledgeBase;
  filteredLibraries: KnowledgeBase[];
  librarySearch: string;
  libraryLoading: boolean;
  canEdit: boolean;
  onCatalog: () => void;
  onLibrarySearchChange: (value: string) => void;
  onOpenLibrary: (id: string) => void;
  onCreateLibrary: () => void;
}) {
  // 切换列表包含当前知识库并标记为选中，让面板始终能回答「我在哪」；
  // 其它库按最近 5 个展示，其余通过「全部知识库」进入目录页。
  const visibleLibraries = useMemo(() => {
    const current = filteredLibraries.find((library) => library.id === selected?.id);
    const others = filteredLibraries.filter((library) => library.id !== selected?.id).slice(0, librarySearch.trim() ? undefined : 5);
    return current ? [current, ...others] : others;
  }, [filteredLibraries, selected?.id, librarySearch]);
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  return <>
    <h1><button className="library-trigger" popoverTarget={id} onClick={event => {
      const rect = event.currentTarget.getBoundingClientRect();
      if (panel.current) {
        panel.current.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 320))}px`;
        panel.current.style.top = `${rect.bottom + 6}px`;
      }
    }}><span>{selected?.name || "知识库"}</span><ChevronDown size={14} /></button></h1>
    <div ref={panel} popover="auto" id={id} className="panel-stack library-popover"
      onToggle={event => {
        if (event.currentTarget.matches(":popover-open")) event.currentTarget.querySelector("input")?.focus();
        else onLibrarySearchChange("");
      }}>
      {screen === "knowledge" && selected && (
        <button className="panel-item panel-back" onClick={() => { panel.current?.hidePopover(); onCatalog(); }}>
          <ArrowLeft size={16} />
          <span>全部知识库</span>
        </button>
      )}
      {screen !== "catalog" && (
        <section className="knowledge-switcher" aria-label="切换知识库">
          <div className="panel-group-heading">
            <span>切换知识库</span>
            <button
              type="button"
              className="panel-heading-action"
              title="新建知识库"
              aria-label="新建知识库"
              disabled={!canEdit}
              onClick={() => { panel.current?.hidePopover(); onCreateLibrary(); }}
            >
              <Plus size={14} />
            </button>
          </div>
          <SearchInput
            label="搜索知识库"
            placeholder="搜索知识库"
            value={librarySearch}
            onChange={(event) => onLibrarySearchChange(event.target.value)}
            onClear={() => onLibrarySearchChange("")}
            className="panel-search"
          />
          <nav className="panel-list" aria-label="最近知识库">
            {visibleLibraries.map((library) => (
              <button
                key={library.id}
                className={`panel-item ${library.id === selected?.id ? "selected" : ""}`}
                aria-current={library.id === selected?.id ? "page" : undefined}
                onClick={() => { panel.current?.hidePopover(); onOpenLibrary(library.id); }}
              >
                <BookOpen size={16} />
                <span>{library.name}</span>
              </button>
            ))}
            {libraryLoading && <p className="panel-empty">正在加载…</p>}
            {!libraryLoading && !visibleLibraries.length && (
              <p className="panel-empty">
                {librarySearch ? "没有匹配的知识库" : "没有其他知识库"}
              </p>
            )}
          </nav>
        </section>
      )}
    </div>
  </>;
}
