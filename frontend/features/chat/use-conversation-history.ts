import { useState, useCallback, useEffect, useRef, type RefObject } from "react";
import { ApiError, request } from "../../lib/http/api";
import type { Conversation } from "./conversation-types";

export function useConversationHistory(userId: string, conversation: Conversation | null,
  cache: RefObject<Map<string, Conversation>>) {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [historyCursor, setHistoryCursor] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState("");
  const historyScope = useRef(userId);
  historyScope.current = userId;
  const historyEpoch = useRef(0);
  const refreshList = useCallback(async (cursor?: string | null) => {
    const currentEpoch = ++historyEpoch.current;
    const scope = userId;
    setHistoryError("");
    setHistoryLoading(true);
    try {
      const page = await request<{ items: Conversation[]; next_cursor: string | null }>(`/conversations${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
      if (historyEpoch.current !== currentEpoch || historyScope.current !== scope) return;
      setConversations(current => cursor ? [...current, ...page.items.filter(item => !current.some(row => row.id === item.id))] : page.items);
      setHistoryCursor(page.next_cursor);
    } catch (error) {
      if (historyEpoch.current === currentEpoch && historyScope.current === scope)
        setHistoryError(error instanceof Error ? error.message : "对话加载失败");
    } finally {
      if (historyEpoch.current === currentEpoch && historyScope.current === scope) setHistoryLoading(false);
    }
  }, [userId]);
  useEffect(() => {
    if (!conversation) return;
    setConversations(items => items.map(item => item.id === conversation.id ? { ...item,
      title: conversation.title, title_source: conversation.title_source, revision: conversation.revision,
      pinned_at: conversation.pinned_at, active_request_id: conversation.active_request_id,
      updated_at: conversation.updated_at } : item));
  }, [conversation?.id, conversation?.title, conversation?.revision, conversation?.active_request_id]);
  const backgroundRequests = conversations.filter(item => item.active_request_id && item.id !== conversation?.id)
    .map(item => item.id).sort().join(",");
  useEffect(() => {
    if (!backgroundRequests) return;
    const controller = new AbortController();
    const timer = setInterval(() => {
      for (const id of backgroundRequests.split(",")) {
        void request<Conversation>(`/conversations/${id}`, { signal: controller.signal }).then(item => {
          if (controller.signal.aborted) return;
          cache.current.set(item.id, item);
          setConversations(items => items.map(row => row.id === id ? { ...row, ...item } : row));
        }).catch(error => {
          if (!controller.signal.aborted && error instanceof ApiError && [403, 404].includes(error.status)) {
            cache.current.delete(id); setConversations(items => items.filter(row => row.id !== id));
          }
        });
      }
    }, 3000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [backgroundRequests, userId, cache]);
  return { conversations, setConversations, historyCursor, historyLoading, historyError, refreshList };
}
