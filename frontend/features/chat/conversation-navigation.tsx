"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Search, SquarePen } from "lucide-react";
import { Tooltip } from "../../components/ui/tooltip";
import { request } from "../../lib/http/api";
import { useAuth } from "../auth/session";
import type { WorkspaceScreen } from "../workspace/workspace-types";
import { useUiStore } from "../workspace/ui-store";
import { WorkspaceLinks } from "../workspace/workspace-links";
import { ConversationHistory, type HistoryItem } from "./conversation-history";
import { RenameConversationDialog, DeleteConversationDialog } from "./conversation-dialogs";
import type { Conversation } from "./conversation-types";
import { useConversationHistory } from "./use-conversation-history";

// 对话页直接使用正在流式更新的列表；其他页面只读取历史摘要。
export function OtherPageHistory({ screen }: { screen: WorkspaceScreen }) {
  const { session } = useAuth();
  const cache = useRef(new Map<string, Conversation>());
  const history = useConversationHistory(session.user.id, null, cache);
  const { refreshList } = history;
  useEffect(() => { void refreshList(); }, [refreshList]);
  return <ConversationNavigation screen={screen} history={history} />;
}

export function updateConversation(item: HistoryItem, changes: { title: string } | { pinned: boolean }) {
  return request<Conversation>(`/conversations/${item.id}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...changes, revision: item.revision }),
  });
}

export function ConversationNavigation({ screen, history, selected, onNew, onLeave, onRename, onChange }: {
  screen: WorkspaceScreen;
  history: ReturnType<typeof useConversationHistory>;
  selected?: string;
  onNew?: () => void;
  onLeave?: () => void;
  onRename?: (item: HistoryItem) => void;
  onChange?: (id: string, updated?: Conversation) => void;
}) {
  const { session } = useAuth();
  const router = useRouter();
  const close = useUiStore(state => state.setSidebarOpen);
  const setSearchOrigin = useUiStore(state => state.setSearchOrigin);
  const { conversations, historyCursor, historyLoading, historyError, refreshList } = history;
  const [dialog, setDialog] = useState<{ kind: "rename" | "delete"; item: HistoryItem }>();
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  function go(url: string) {
    onLeave?.();
    close(false);
    router.push(url, { scroll: false });
  }
  async function change(item: HistoryItem, action: "rename" | "pin" | "delete") {
    setBusy(true);
    setError("");
    try {
      if (action === "delete") {
        await request(`/conversations/${item.id}`, { method: "DELETE" });
        try { localStorage.removeItem(`work-scene:${session.user.id}:${item.id}`); } catch { /* 本地存储不可用。 */ }
        onChange?.(item.id);
        try { sessionStorage.removeItem(`rag-chat-draft:${session.user.id}:${item.id}`); } catch { /* 本地存储不可用。 */ }
      } else {
        const updated = await updateConversation(item, action === "pin" ? { pinned: !item.pinned_at } : { title: title.trim() });
        onChange?.(item.id, updated);
      }
      setDialog(undefined);
      void refreshList();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "操作失败，请重试"); }
    finally { setBusy(false); }
  }
  const modal = { title, modalBusy: busy, modalError: error, close: () => { setDialog(undefined); setError(""); } };
  return <>
    <div className="conversation-actions">
      <button className="start-chat" onClick={onNew ?? (() => go("/?chat=1"))}><SquarePen size={16} />新建对话</button>
      <Tooltip content="搜索对话 (Ctrl/⌘+K)" side="right">
        <button type="button" className="icon-button history-search-trigger" aria-label="搜索对话"
          aria-haspopup="dialog" aria-keyshortcuts="Control+K Meta+K" onClick={event => setSearchOrigin(event.currentTarget)}>
          <Search size={16} aria-hidden />
        </button>
      </Tooltip>
    </div>
    <ConversationHistory items={conversations} selected={selected}
      onSelect={id => go(`/?conversation=${encodeURIComponent(id)}`)}
      onRename={item => {
        if (item.id === selected && onRename) return onRename(item);
        setError(""); setTitle(item.title); setDialog({ kind: "rename", item });
      }}
      onDelete={item => { setError(""); setTitle(item.title); setDialog({ kind: "delete", item }); }}
      onPin={item => void change(item, "pin")} cursor={historyCursor} onMore={() => void refreshList(historyCursor)}
      busy={historyLoading} error={historyError} retry={() => void refreshList()}>
      <WorkspaceLinks screen={screen} />
    </ConversationHistory>
    {!dialog && error && <p role="alert" className="form-error">{error}</p>}
    {dialog?.kind === "rename" && <RenameConversationDialog {...modal} setTitle={setTitle}
      rename={event => { event.preventDefault(); void change(dialog.item, "rename"); }} />}
    {dialog?.kind === "delete" && <DeleteConversationDialog {...modal} remove={() => void change(dialog.item, "delete")} />}
  </>;
}
