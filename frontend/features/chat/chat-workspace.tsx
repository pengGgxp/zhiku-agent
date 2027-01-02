"use client";

import { mergeHeldText, prepareTurn, type HeldInput } from "./chat-draft";
import { usePendingInputs } from "./use-pending-inputs";
import { applyMessageEvent, recoveryStatus, upsert } from "./message-stream";
import { ChatMessage } from "./chat-message";
import type { Message } from "./message-types";
import { appendReadingQuote, mentionRanges, mentionToken, pruneMentions, type DraftMention } from "./message-mentions";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  ArrowDown,
  Check,
  ChevronDown,
  CircleAlert,
  Loader2,
  Minimize2,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  RefreshCw,
  Square,
  X,
} from "lucide-react";
import { ShimmeringText } from "@animate-ui/react/primitives/texts/shimmering";
import type { Conversation } from "./conversation-types";
import { useConversationHistory } from "./use-conversation-history";
import { useConversationInspector } from "./conversation-inspector";
import { ApiError, request, streamRequest } from "../../lib/http/api";
import { ConversationSearch, InlineConversationTitle } from "./conversation-history";
import { useAuth } from "../auth/session";
import { listPublicModels, type PublicModelList } from "../../lib/unified-models";
import { ConversationNavigation, updateConversation } from "./conversation-navigation";
import { generationPhase } from "./generation-phase";
import { WorkspaceNavigation, useWorkspaceInspector } from "../workspace/workspace-shell";
import { WorkSurface, useWorkSurface } from "../workspace/work-surface";
import { latestWorkChange, type WorkMention } from "../workspace/work-reference";
import { candidateOf, newWork, restoreWork, workLabel, workTab } from "../workspace/work-registry";
import { WorkspaceHeader, WorkspaceSkeleton } from "../workspace/workspace-header";
import { useUiStore } from "../workspace/ui-store";
import { AnimatePresence, Motion, springPress, springToast } from "../../components/ui/motion";
import "./chat.css";
import { useRouter, useSearchParams } from "next/navigation";
import { RequestModelPicker } from "../models/request-model-picker";
import { ExtensionPicker } from "../extensions/extension-picker";
import { ExtensionSlashMenu, type SlashMenuHandle } from "../extensions/extension-slash-menu";
import type { ExtensionSelection } from "../extensions/extension-data";
import { DocumentMentionMenu, knowledgeMentionCount, type MentionMenuHandle, type MentionReference } from "./document-mention-menu";
import { CloudComputerProvider } from "../cloud-computer/cloud-computer-context";
import { Tooltip } from "../../components/ui/tooltip";
import { ConversationContextControl, type ConversationContextState } from "./conversation-context-control";
import { acceptContextState } from "./conversation-context-state";
import { type ToolEvent } from "./conversation-display";
import "./conversation-experience.css";
import { ComposerRecent, rememberLibrary } from "./composer-recent";
import "./composer.css";
import { AttachmentButton, DraftAttachments, useChatAttachments, type ChatAttachment } from "./chat-attachments";
import { acceptsAttachments, mediaForThinking, planAttachments, plannedRouteSupportsTools, resolveWebSearch, type WebSearchMode } from "./agent-media";
import { resolveAgentThinking, scopedThinkingOverride, type ThinkingOverride } from "./agent-thinking";
import { noExtensions, resolveAgentExtensions, type DraftExtensionSelection } from "./agent-extensions";

type Library = {
  id: string;
  name: string;
  description?: string | null;
  document_count: number;
  status: string;
};
type ModelOptions = PublicModelList;
function hasSelectedExtensions(selection?: ExtensionSelection | null) {
  return !!(selection?.skill_ids.length || selection?.mcp_server_ids.length);
}

/** 用户目录可能同时包含图片、向量与重排能力，对话只使用已声明 Chat 的标准模型。 */
function chatModelOptions(directory: PublicModelList): ModelOptions {
  return { default_model_id: directory.default_model_id,
    models: directory.models.filter(item => item.capabilities.includes("chat")) };
}

/** 上下文、发送与压缩共享同一标准模型及思考版本，重连不重选供应商。 */
function chatModelSelection(modelId: string, thinkingVersion: number, thinkingId: string) {
  return { model_id: modelId, thinking_config_version: thinkingVersion,
    ...(thinkingId ? { thinking_option_id: thinkingId } : {}) };
}

/** 恢复历史标准 ID；失效时沿用现有默认/当前可用模型回退顺序。 */
function restoreChatModel(options: ModelOptions, messages: Message[], current: string) {
  const previous = messages.findLast(item => item.role === "assistant" && item.model_id)?.model_id;
  const available = options.models.filter(item => item.available);
  const restored = available.find(item => item.id === previous);
  const fallback = available.find(item => item.id === options.default_model_id)
    ?? available.find(item => item.id === current) ?? available[0];
  return { id: restored?.id ?? (previous ? fallback?.id : available.find(item => item.id === current)?.id ?? fallback?.id) ?? "",
    unavailable: !!previous && !restored };
}
type ContextResponse = {
  estimated_input_tokens: number; capacity: number | null; output_reserve: number | null;
  eligible: boolean; status: ConversationContextState["status"];
  window_id?: string | null; context_revision?: number;
};
const emptyContext: ConversationContextState = {
  estimatedInputTokens: null, capacity: null, outputReserve: null, eligible: false, status: "idle",
};
function contextState(value: ContextResponse): ConversationContextState {
  return { estimatedInputTokens: value.estimated_input_tokens, capacity: value.capacity,
    outputReserve: value.output_reserve, eligible: value.eligible, status: value.status,
    windowId: value.window_id, contextRevision: value.context_revision };
}
type Generation = {
  controller: AbortController;
  conversationId: string;
  requestId: string;
  epoch: number;
};

export type ReaderChat = {
  extension?: { key: string; prompt: string; selection?: ExtensionSelection; intro: React.ReactNode };
  resources?: import("./document-mention-menu").MentionResource[];
  documents: import("./document-mention-menu").MentionDocument[];
  onCreated: (id: string) => void;
  quote?: { text: string; focus: boolean; documentId: string };
  onCitation: (citation: import("./message-types").Citation, messageId: string, fallback: () => void) => void;
};

export function ChatWorkspace({
  reader,
  libraries,
  conversationId,
  libraryId,
  libraryLoading,
  libraryError,
}: {
  reader?: ReaderChat;
  libraries: Library[];
  conversationId: string | null;
  libraryId: string | null;
  libraryLoading: boolean;
  libraryError: boolean;
}) {
  const router = useRouter();
  const { session } = useAuth();
  const inspector = useWorkspaceInspector();
  const workScope = (id: string | null) => JSON.stringify([session?.user.id, id, libraryId]);
  const searchParams = useSearchParams();
  const assist = !reader && !libraryId && !conversationId ? searchParams.get("assist") : null;
  const account = session.user.id;
  const surface = useWorkSurface(workScope(conversationId) + (assist ?? ""),
    !reader && conversationId ? `work-scene:${account}:${conversationId}` : "",
    item => restoreWork(account, item));
  const workOpen = !!surface.work && surface.layout !== "chat";
  useLayoutEffect(() => {
    if (!workOpen) return;
    inspector.setWorkOpen(true);
    return () => inspector.setWorkOpen(false);
  }, [workOpen, inspector.setWorkOpen]);
  const [conversation, setConversation] = useState<Conversation | null>(null);
  const [mention, setMention] = useState<WorkMention>();
  const [choosing, setChoosing] = useState(false);
  const transferTo = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!conversationId || transferTo.current !== conversationId) return;
    transferTo.current = null;
    surface.show("split");
  }, [conversationId]);
  const target = mention?.reference;
  const change = useMemo(() => conversation?.id === conversationId
    ? latestWorkChange(surface.work, conversation.messages) : undefined, [conversation, conversationId, surface.work]);
  const taskId = useMemo(() => surface.work && conversation?.id === conversationId
    ? conversation.messages.flatMap(message => message.tool_events ?? [])
      .filter(event => event.status === "completed").map(candidateOf)
      .findLast(item => item && item.kind === surface.work?.kind && item.work_id === surface.work?.id)?.task_id
    : undefined, [conversation, conversationId, surface.work]);
  const [manualChoice, setDraftExtensions] = useState<DraftExtensionSelection | null>(null);
  const [question, setQuestion] = useState("");
  const [documentMentions, setDocumentMentions] = useState<DraftMention[]>([]);
  const [caret, setCaret] = useState(0);
  const [extensionBusy, setExtensionBusy] = useState(false);
  const [slashState, setSlashState] = useState<{ open: boolean; option?: string }>({ open: false });
  const [mentionState, setMentionState] = useState<{ open: boolean; option?: string }>({ open: false });
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const insertionCaret = useRef<number | null>(null);
  const slashMenu = useRef<SlashMenuHandle>(null);
  const mentionMenu = useRef<MentionMenuHandle>(null);
  const updateSlashState = useCallback((open: boolean, option?: string) => setSlashState(current =>
    current.open === open && current.option === option ? current : { open, option }), []);
  const updateMentionState = useCallback((open: boolean, option?: string) => setMentionState(current =>
    current.open === open && current.option === option ? current : { open, option }), []);
  const attachments = useChatAttachments();
  const [dragging, setDragging] = useState(false);
  const [modelOptions, setModelOptions] = useState<ModelOptions | null>(null);
  const [modelId, setModelId] = useState("");
  const [thinkingOverride, setThinkingOverride] = useState<ThinkingOverride | null>(null);
  const [thinkingStale, setThinkingStale] = useState(false);
  const [modelError, setModelError] = useState("");
  const [modelLoading, setModelLoading] = useState(true);
  const [modelAttempt, setModelAttempt] = useState(0);
  const [webMode, setWebMode] = useState<WebSearchMode>("auto");
  const [webAvailable, setWebAvailable] = useState(false);
  const [webFailed, setWebFailed] = useState(false);
  const [webAttempt, setWebAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setWebFailed(false);
    request<{ available: boolean }>("/search/availability", { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setWebAvailable(value.available); })
      .catch(() => { if (!controller.signal.aborted) { setWebAvailable(false); setWebFailed(true); } });
    return () => controller.abort();
  }, [webAttempt, session.user.id]);
  useEffect(() => { setWebMode("auto"); }, [session.user.id]);
  const [loading, setLoading] = useState(false);
  const [conversationError, setConversationError] = useState("");
  const [reloadAttempt, setReloadAttempt] = useState(0);
  const [asking, setAsking] = useState(false);
  const [phase, setPhase] = useState("");
  const [browserReconnecting, setBrowserReconnecting] = useState(false);
  const [drainAttempt, setDrainAttempt] = useState(0);
  const [clock, setClock] = useState(Date.now);
  const [contextInfo, setContextInfo] = useState<ConversationContextState>(emptyContext);
  const [contextLoading, setContextLoading] = useState(false);
  const [contextError, setContextError] = useState("");
  const [contextAttempt, setContextAttempt] = useState(0);
  const [compactRequest, setCompactRequest] = useState(0);
  const [latest, setLatest] = useState(false);
  const setSidebar = useUiStore((state) => state.setSidebarOpen);
  const [notice, setNotice] = useState<{
    text: string;
    error?: boolean;
  } | null>(null);
  const { resetInspector, actions, hasDetails, togglePanel, panel } = useConversationInspector(conversationId, conversation, session?.user.id ?? "");
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState("");
  const [modalBusy, setModalBusy] = useState(false);
  const [modalError, setModalError] = useState("");
  const generation = useRef<Generation | null>(null);
  const epoch = useRef(0);
  const viewRef = useRef<Conversation | null>(null);
  const sending = useRef(false);
  const stopping = useRef(false);
  const scrollArea = useRef<HTMLDivElement>(null);
  const pendingScroll = useRef<{ id: string; top: number } | null>(null);
  const follow = useRef(true);
  const restoredModelFor = useRef<string | null>(null);
  const cache = useRef(new Map<string, Conversation>());
  const draftPrefix = `rag-chat-draft:${session.user.id}:`;
  const draftRouteKey = draftPrefix + (conversationId ?? (assist ? `assist:${assist}`
    : reader?.extension ? `extension:${reader.extension.key}`
    : reader?.resources ? `resources:${reader.resources.map(r => r.id).join(",")}` : reader ? `reader:${reader.documents.map(d=>d.id).join(",")}` : libraryId ? `new-library:${libraryId}` : "new"));
  const draftLibrary = libraryId ? libraries.find(item => item.id === libraryId && item.status !== "archived") : undefined;
  const libraryEntryBlocked = !!libraryId && (libraryLoading || libraryError || !draftLibrary);
  const inputScope = conversation ? `${draftPrefix}${conversation.id}:pending` : `${draftRouteKey}:pending`;
  const { heldScope, held, heldInputs, setHeld } = usePendingInputs(inputScope);
  const draftKey = useRef(draftRouteKey);
  const librarySeed = useRef<string | null>(null);
  const draftReady = useRef(false);
  const draftSending = useRef(false);
  const cacheScope = useRef(draftPrefix);
  const liveDraft = useRef({ mention, text: question, mentions: documentMentions, attachments: attachments.ready, scroll: 0, follow: true });
  liveDraft.current = { mention, text: question, mentions: documentMentions,
    attachments: attachments.ready.filter(item => !!item.resource_id), scroll: scrollArea.current?.scrollTop ?? 0, follow: follow.current };
  function restoreHeld(entries: HeldInput[], prepend = false) {
    const first = entries[0]?.workReference;
    setMention(first && entries.every(item => JSON.stringify(item.workReference) === JSON.stringify(first))
      ? { reference: first, label: workLabel(first) } : undefined);
    const draft = liveDraft.current;
    const { text, mentions } = mergeHeldText(draft, entries, prepend);
    liveDraft.current = { ...draft, text, mentions };
    setQuestion(text);
    setDocumentMentions(mentions);
    attachments.merge(entries.flatMap(item => item.attachments ?? []));
  }
  function updateHeldFromEvent(name: string, data: unknown) {
    if (name === "steered") setHeld(items => items.filter(item => item.id !== (data as { id: string }).id));
    if (name === "steering_rejected") {
      const rejection = data as { id: string; error: string };
      setHeld(items => items.map(item => item.id === rejection.id ? { ...item, error: rejection.error } : item));
      report(new Error(rejection.error));
    }
  }
  const targetMessage = searchParams.get("message");
  const [highlightedMessage, setHighlightedMessage] = useState<string | null>(null);
  function saveDraft() {
    if (!draftReady.current || librarySeed.current === draftKey.current) return;
    liveDraft.current = { ...liveDraft.current, scroll: scrollArea.current?.scrollTop ?? liveDraft.current.scroll,
      follow: follow.current };
    if (!draftSending.current) try { sessionStorage.setItem(draftKey.current, JSON.stringify(liveDraft.current)); } catch { /* Full storage must not block chatting. */ }
    if (viewRef.current) cache.current.set(viewRef.current.id, viewRef.current);
    if (cache.current.size > 20) cache.current.delete(cache.current.keys().next().value!);
  }
  const persistDraft = useRef(saveDraft);
  persistDraft.current = saveDraft;
  useEffect(() => {
    if (draftKey.current === draftRouteKey) saveDraft();
  }, [question, mention, documentMentions, attachments.ready.map(item => item.id).join(",")]);
  useEffect(() => {
    const save = () => persistDraft.current();
    window.addEventListener("pagehide", save);
    const clear = () => {
      draftReady.current = false;
      cache.current.clear();
      for (let index = sessionStorage.length - 1; index >= 0; index--) {
        const key = sessionStorage.key(index); if (key?.startsWith("rag-chat-draft:")) sessionStorage.removeItem(key);
      }
    };
    window.addEventListener("rag-session-expired", clear);
    window.addEventListener("rag-session-ended", clear);
    return () => { save(); window.removeEventListener("pagehide", save); window.removeEventListener("rag-session-expired", clear); window.removeEventListener("rag-session-ended", clear); };
  }, []);
  viewRef.current = conversation;
  const model = modelOptions?.models.find(item => item.id === modelId);
  const capability = model?.thinking;
  const thinking = resolveAgentThinking(capability, scopedThinkingOverride(thinkingOverride, draftRouteKey, modelId, capability));
  const { version: thinkingVersion, optionId: thinkingId } = thinking;
  const selectedModel = useMemo(() => mediaForThinking(model, thinkingId), [model, thinkingId]);
  const toolPlan = planAttachments(attachments.ready, selectedModel, true);
  const toolsFit = !!selectedModel?.available && !toolPlan.error;
  const draftWebSearch = resolveWebSearch(webMode, webAvailable, toolsFit);
  const entrySelection = !conversationId && reader?.extension?.selection;
  const draftExtensionChoice = manualChoice?.scope === draftRouteKey ? manualChoice
    : entrySelection ? { scope: draftRouteKey, selected: entrySelection } : null;
  const { draft: draftExtensions, selected: selectedExtensions } = resolveAgentExtensions(conversation, draftExtensionChoice, draftRouteKey, toolsFit);
  const extensionScope = selectedExtensions ? `${selectedExtensions.skill_ids.join(",")}:${selectedExtensions.mcp_server_ids.join(",")}` : "";
  const draftRequiresTools = draftWebSearch === true || hasSelectedExtensions(selectedExtensions) || knowledgeMentionCount(documentMentions) > 0;
  const draftMedia = draftRequiresTools ? toolPlan : planAttachments(attachments.ready, selectedModel);
  const webUnavailableError = webMode === "on" && !webAvailable ? "联网搜索暂不可用，请关闭联网后重试。" : "";
  const autoWebActive = webMode === "auto" && webAvailable && !draftMedia.error
    && plannedRouteSupportsTools(attachments.ready, selectedModel, draftMedia.modes, draftRequiresTools);
  const webStatus = webFailed ? "联网状态加载失败，点击重试" : !webAvailable ? "联网搜索暂不可用"
    : webMode === "on" ? "联网已开启 · 按有效调用计费"
    : webMode === "off" ? "联网已关闭" : autoWebActive ? "自动联网 · 按有效调用计费"
    : toolsFit ? "默认不联网，点击开启" : "此请求无法联网";
  const refreshThinkingConflict = useCallback((error: unknown) => {
    if (!(error instanceof ApiError) || error.status !== 409 || !error.message.includes("思考配置")) return false;
    setThinkingOverride(null);
    setThinkingStale(true);
    setModelAttempt(value => value + 1);
    return true;
  }, []);
  const activeComposerMenu = mentionState.open ? mentionState : slashState;
  useEffect(() => {
    const input = composerInput.current;
    const overlay = input?.parentElement?.querySelector<HTMLElement>(".composer-mention-overlay");
    if (!input || !overlay) return;
    const sync = () => {
      overlay.style.width = `${input.clientWidth}px`;
      overlay.style.height = `${input.clientHeight}px`;
      overlay.scrollTop = input.scrollTop;
    };
    const observer = new ResizeObserver(sync);
    observer.observe(input);
    sync();
    return () => observer.disconnect();
  }, [documentMentions.length]);
  useEffect(() => {
    const controller = new AbortController();
    setContextError("");
    if (!conversation?.id || !selectedModel?.available || selectedModel.input_modality_options?.length === 0 || modelLoading || modelError || thinkingStale) {
      setContextLoading(false);
      setContextInfo({ ...emptyContext, capacity: selectedModel?.context_capacity ?? null,
        outputReserve: selectedModel?.max_output_tokens ?? null });
      return;
    }
    setContextInfo(emptyContext);
    setContextLoading(true);
    const params = new URLSearchParams(Object.entries(chatModelSelection(modelId, thinkingVersion, thinkingId))
      .map(([key, value]) => [key, String(value)]));
    if (draftWebSearch !== undefined) params.set("web_search", String(draftWebSearch));
    request<ContextResponse>(`/conversations/${conversation.id}/context?${params}`,
      { signal: controller.signal }).then(value => {
        if (!controller.signal.aborted) setContextInfo(current => acceptContextState(current, contextState(value)));
      }).catch(error => {
        if (!controller.signal.aborted && !refreshThinkingConflict(error)) setContextError(
          error instanceof Error ? error.message : "上下文状态加载失败");
      }).finally(() => { if (!controller.signal.aborted) setContextLoading(false); });
    return () => controller.abort();
  }, [conversation?.id, modelId, selectedModel, thinkingId, thinkingVersion, thinkingStale, modelLoading, modelError,
    refreshThinkingConflict, contextAttempt, draftWebSearch, extensionScope]);

  const report = useCallback((error: unknown) => {
    setNotice({
      text: error instanceof Error ? error.message : "请求失败，请重试",
      error: true,
    });
  }, []);
  const history = useConversationHistory(session.user.id, conversation, cache);
  const { setConversations, refreshList } = history;
  const [branching, setBranching] = useState(false);
  async function branch(id: string, messageId: string) {
    if (branching) return;
    setBranching(true);
    try {
      const created = await request<{ id: string }>(`/conversations/${id}/messages/${messageId}/branch`, { method: "POST" });
      void refreshList();
      if (viewRef.current?.id !== id) return;
      if (reader) reader.onCreated(created.id);
      else router.push(`/?conversation=${encodeURIComponent(created.id)}`);
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : "新建对话失败，请重试" });
    } finally {
      setBranching(false);
    }
  }
  const stopGeneration = useCallback(async () => {
    const active = generation.current;
    if (!active) return;
    await request(`/conversations/${active.conversationId}/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request_id: active.requestId }),
    });
  }, []);
  useEffect(() => {
    void refreshList();
    return () => {
      epoch.current++;
      generation.current?.controller.abort();
    };
  }, [refreshList, stopGeneration]);
  useEffect(() => {
    const controller = new AbortController();
    setModelLoading(true);
    setModelError("");
    listPublicModels(controller.signal).then(directory => {
      if (!controller.signal.aborted) {
        const data = chatModelOptions(directory);
        setModelOptions(data);
        setModelId(current => data.models.some(item => item.id === current && item.available) ? current
          : data.models.find(item => item.id === data.default_model_id && item.available)?.id
            ?? data.models.find(item => item.available)?.id ?? "");
      }
    }).catch(error => {
      if (!controller.signal.aborted) setModelError(error instanceof Error ? error.message : "模型加载失败");
    }).finally(() => { if (!controller.signal.aborted) setModelLoading(false); });
    return () => controller.abort();
  }, [modelAttempt]);
  useEffect(() => {
    setThinkingOverride(choice => scopedThinkingOverride(choice, draftRouteKey, modelId, capability));
  }, [draftRouteKey, modelId, capability]);
  useLayoutEffect(() => {
    // Swap the body before paint; a route change must never display another chat.
    if (conversationId && viewRef.current?.id === conversationId && cacheScope.current === draftPrefix) return;
    const controller = new AbortController();
    const currentEpoch = ++epoch.current;
    saveDraft();
    if (cacheScope.current !== draftPrefix) { cache.current.clear(); setConversations([]); cacheScope.current = draftPrefix; }
    draftReady.current = false;
    draftSending.current = false;
    generation.current?.controller.abort();
    generation.current = null;
    sending.current = false;
    setAsking(false);
    setPhase("");
    setBrowserReconnecting(false);
    draftKey.current = draftRouteKey;
    let draft: typeof liveDraft.current | null = null;
    try { draft = JSON.parse(sessionStorage.getItem(draftKey.current) ?? "null"); } catch { /* Ignore malformed local drafts. */ }
    // 有草稿就恢复原样，不把已删除的提及再次插入。
    librarySeed.current = libraryId && !draft ? draftRouteKey : null;
    let text = typeof draft?.text === "string" ? draft.text : (!conversationId && reader?.extension?.prompt) || "";
    const mentions: DraftMention[] = Array.isArray(draft?.mentions) ? draft.mentions : [];
    if (!conversationId && reader && !text) {
      for (const mention of [
        ...reader.documents.map(doc => ({...doc, kind:"document" as const})),
        ...(reader.resources ?? []).map(file => ({...file, kind:"resource" as const})),
      ]) {
        const token = mentionToken(mention);
        mentions.push({...mention,start:text.length,end:text.length+token.length});
        text += token + " ";
      }
    }
    setChoosing(false);
    setMention(draft?.mention);
    if (assist) {
      const key = `work-assist:${account}:${assist}`;
      const handoff = sessionStorage.getItem(key);
      if (handoff) {
        const tab = restoreWork(account, JSON.parse(handoff));
        if (tab) surface.open(tab);
      }
    }
    liveDraft.current = { text, mentions, mention: draft?.mention,
      attachments: Array.isArray(draft?.attachments) ? draft.attachments : [],
      scroll: draft?.scroll ?? 0, follow: draft?.follow ?? true };
    setQuestion(text);
    setDocumentMentions(mentions);
    setCaret(text.length);
    attachments.restore(Array.isArray(draft?.attachments) ? draft.attachments : []);
    draftReady.current = true;
    resetInspector();
    const cached = conversationId ? cache.current.get(conversationId) : null;
    setConversation(cached ?? null);
    setConversationError("");
    follow.current = !targetMessage && (draft?.follow ?? !draft);
    const restoreScroll = draft?.scroll ?? 0;
    pendingScroll.current = conversationId && !targetMessage ? { id: conversationId, top: restoreScroll } : null;
    setLoading(!!conversationId && !cached);
    setEditing(false);
    if (conversationId) void request<Conversation>(`/conversations/${encodeURIComponent(conversationId)}`, { signal: controller.signal })
      .then(item => {
        if (!controller.signal.aborted && epoch.current === currentEpoch) {
          cache.current.set(item.id, item); setConversation(item);
        }
      })
      .catch(error => {
        if (!controller.signal.aborted && epoch.current === currentEpoch) {
          cache.current.delete(conversationId!); setConversation(null);
          setConversationError(error instanceof Error ? error.message : "对话加载失败");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted && epoch.current === currentEpoch) setLoading(false);
      });
    return () => controller.abort();
  }, [conversationId, reloadAttempt, draftPrefix, draftRouteKey, libraryId]);
  const appliedQuote = useRef<ReaderChat["quote"]>(undefined);
  useLayoutEffect(() => {
    const quote = reader?.quote;
    if (!reader || !quote || appliedQuote.current === quote) return;
    appliedQuote.current = quote;
    const doc = reader.documents.find(doc => doc.id === quote.documentId);
    const file = reader.resources?.find(item => item.id === quote.documentId);
    if (!doc && !file) return;
    const { text, mentions } = appendReadingQuote(liveDraft.current,
      doc ? { ...doc, kind: "document" } : { ...file!, kind: "resource" }, quote.text);
    liveDraft.current = { ...liveDraft.current, text, mentions };
    setQuestion(text);
    setDocumentMentions(mentions);
    setCaret(text.length);
    if (quote.focus) insertionCaret.current = text.length;
  }, [reader?.quote]);
  useLayoutEffect(() => {
    if (!draftLibrary || libraryEntryBlocked || librarySeed.current !== draftRouteKey) return;
    const mention = { kind: "knowledge_base" as const, id: draftLibrary.id, name: draftLibrary.name };
    const token = mentionToken(mention);
    const text = `${token} `;
    const mentions = [{ ...mention, start: 0, end: token.length }];
    librarySeed.current = null;
    liveDraft.current = { ...liveDraft.current, text, mentions };
    setQuestion(text);
    setDocumentMentions(mentions);
    setCaret(text.length);
  }, [draftLibrary, draftRouteKey, libraryEntryBlocked]);
  useLayoutEffect(() => {
    const position = pendingScroll.current;
    const area = scrollArea.current;
    if (!position || position.id !== conversation?.id || !area) return;
    area.scrollTo({ top: position.top || (follow.current ? area.scrollHeight : 0), behavior: "instant" });
    pendingScroll.current = null;
  }, [conversation?.id, loading]);
  useEffect(() => {
    if (loading || !targetMessage || conversation?.id !== conversationId) return;
    follow.current = false;
    const frame = requestAnimationFrame(() => {
      const target = document.getElementById(`chat-message-${targetMessage}`);
      if (target) { target.scrollIntoView({ block: "center", behavior: "instant" }); setHighlightedMessage(targetMessage); }
    });
    const timer = setTimeout(() => setHighlightedMessage(null), 4500);
    return () => { cancelAnimationFrame(frame); clearTimeout(timer); };
  }, [targetMessage, conversation?.id, conversationId, loading]);
  useEffect(() => {
    if (!modelOptions || loading || (conversationId && conversation?.id !== conversationId)) return;
    const target = conversationId ?? "new";
    if (restoredModelFor.current === target) return;
    restoredModelFor.current = target;
    const restored = restoreChatModel(modelOptions, conversation?.messages ?? [], modelId);
    setModelId(current => restoreChatModel(modelOptions, conversation?.messages ?? [], current).id);
    if (restored.unavailable) {
      setNotice({ text: modelOptions.models.some(item => item.available) ? "之前的模型暂不可用，已选择其他可用模型" : "之前的模型暂不可用，请稍后重试" });
    }
  }, [conversationId, conversation, loading, modelOptions]);
  useEffect(() => {
    const area = scrollArea.current;
    if (area && follow.current) area.scrollTop = area.scrollHeight;
  }, [conversation?.messages, asking, phase]);
  useEffect(() => {
    if (!notice || notice.error) return;
    const timer = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [notice]);
  // A refreshed page can inspect and stop the already-running server request.
  useEffect(() => {
    if (!conversation?.active_request_id || asking) return;
    const id = conversation.id;
    const controller = new AbortController();
    let pending: ReturnType<typeof setTimeout> | undefined;
    const reload = () => {
      request<Conversation>(`/conversations/${id}`)
        .then((item) => {
          if (!controller.signal.aborted && viewRef.current?.id === id && !generation.current)
            setConversation(item);
        })
        .catch(error => {
          if (!controller.signal.aborted && viewRef.current?.id === id && error instanceof ApiError && [403, 404].includes(error.status)) {
            cache.current.delete(id); setConversation(null); setConversationError(error.message);
          }
        });
    };
    void streamRequest(`/conversations/${id}/requests/${conversation.active_request_id}/events`, undefined, controller.signal, (name, data) => {
      if (controller.signal.aborted) return;
      updateHeldFromEvent(name, data);
      if (name === "browser_connection") setBrowserReconnecting((data as { reconnecting: boolean }).reconnecting);
      if (name === "model_recovering") setPhase(recoveryStatus(data));
      if (name === "model_resuming" || name === "phase" || name === "agent_step") setPhase("处理中");
      if (name === "thinking_delta") setPhase("正在思考");
      if (name === "delta") setPhase("正在生成回答");
      if (name === "tool_started") setPhase(`正在执行${(data as { label?: string }).label ?? "工具"}`);
      if (name === "done") { setPhase(""); setBrowserReconnecting(false); }
      if (!pending) pending = setTimeout(() => { pending = undefined; reload(); }, 250);
    }).catch(() => { if (!controller.signal.aborted) reload(); });
    const timer = setInterval(reload, 1500);
    return () => { controller.abort(); clearInterval(timer); if (pending) clearTimeout(pending); };
  }, [conversation?.id, conversation?.active_request_id, asking]);
  useEffect(() => {
    if (!conversation || conversation.title_source !== "temporary" || conversation.active_request_id
        || !conversation.messages.some(item => item.role === "assistant" && item.status === "completed")
        || (conversation.title_task_status && !["queued", "running"].includes(conversation.title_task_status))) return;
    const controller = new AbortController();
    let count = 0;
    const timer = setInterval(() => {
      if (++count > 30) { clearInterval(timer); return; }
      void request<Conversation>(`/conversations/${conversation.id}`, { signal: controller.signal }).then(item => {
        if (!controller.signal.aborted && viewRef.current?.id === item.id) {
          setConversation(current => current && ({ ...current, title: item.title, revision: item.revision,
            title_source: item.title_source, title_task_status: item.title_task_status }));
          if (item.title_source !== "temporary") void refreshList();
        }
      }).catch(() => {});
    }, 2000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [conversation?.id, conversation?.title_source, conversation?.title_task_status, conversation?.active_request_id, asking, refreshList]);

  function newChat() {
    saveDraft();
    if (libraryId || assist) {
      setDraftExtensions(null);
      setSidebar(false);
      router.push("/?chat=1", { scroll: false });
      return;
    }
    setDraftExtensions(null);
    ++epoch.current;
    generation.current?.controller.abort();
    generation.current = null;
    sending.current = false;
    attachments.reset();
    setConversation(null);
    setConversationError("");
    setLoading(false);
    setQuestion("");
    setMention(undefined);
    setDocumentMentions([]);
    draftKey.current = draftPrefix + "new";
    liveDraft.current = { mention: undefined, text: "", mentions: [], attachments: [], scroll: 0, follow: true };
    try { sessionStorage.removeItem(draftKey.current); } catch { /* Optional persistence. */ }
    setAsking(false);
    setSidebar(false);
    resetInspector();
    follow.current = true;
    if (conversationId) router.push("/?chat=1", { scroll: false });
    requestAnimationFrame(() => composerInput.current?.focus());
  }
  async function reloadCurrent(id: string, currentEpoch: number) {
    try {
      const saved = await request<Conversation>(`/conversations/${id}`);
      if (epoch.current === currentEpoch) setConversation(current => ({ ...saved,
        messages: saved.messages.reduce((messages, message) => upsert(messages, message),
          current?.id === id ? current.messages.filter(item => saved.messages.some(row => row.id === item.id)) : []),
      }));
      return saved;
    } catch (error) {
      if (epoch.current === currentEpoch) report(error);
    }
  }
  async function stop(immediate?: HeldInput) {
    const id = generation.current?.conversationId ?? conversation?.id;
    const requestId = generation.current?.requestId ?? conversation?.active_request_id;
    if (!id || !requestId || stopping.current) return;
    const currentEpoch = epoch.current;
    stopping.current = true;
    try {
      if (generation.current) {
        const active = generation.current;
        await stopGeneration();
        active.controller.abort();
      } else {
        await request(`/conversations/${id}/stop`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ request_id: requestId }),
        });
      }
      const saved = await reloadCurrent(id, currentEpoch);
      if (epoch.current !== currentEpoch) return;
      const accepted = new Set(saved?.messages.flatMap(message => message.display_blocks ?? [])
        .filter(block => block.type === "user").map(block => block.id));
      const restore = heldInputs.filter(item => item.id !== immediate?.id && !accepted.has(item.id));
      setHeld(immediate && !accepted.has(immediate.id) ? [{ ...immediate, id: crypto.randomUUID(), turn: undefined, immediate: true }] : []);
      if (restore.length) restoreHeld(restore);
    } catch (error) {
      if (epoch.current === currentEpoch) {
        if (immediate && !heldInputs.some(item => item.id === immediate.id))
          restoreHeld([immediate], true);
        report(error);
      }
    } finally {
      stopping.current = false;
      setDrainAttempt(value => value + 1);
    }
  }

  async function holdInput(mode: "steer" | "queue" | "interrupt") {
    const id = conversation?.id;
    const turn = conversation?.active_request_id;
    const text = question.trim();
    if (!canFollowUp || !id || !turn || stopping.current) return;
    const leading = question.length - question.trimStart().length;
    const mentions = documentMentions.map(item => ({ ...item, start: item.start - leading, end: item.end - leading }));
    const entry: HeldInput = { id: crypto.randomUUID(), text, turn: mode === "steer" ? turn : undefined,
      attachments: attachments.ready, mentions, workReference: target };
    setMention(undefined);
    setQuestion("");
    setDocumentMentions([]);
    liveDraft.current = { ...liveDraft.current, mention: undefined, text: "", mentions: [], attachments: [] };
    attachments.reset(false);
    if (mode === "interrupt") {
      await stop(entry);
      return;
    }
    setHeld(items => [...items, entry]);
    if (mode === "queue") return;
    const submit = () => request<{ id: string; status: string; error?: string }>(`/conversations/${id}/requests/${turn}/steer`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message_id: entry.id, text, attachment_ids: entry.attachments?.map(item => item.id),
        work_reference: entry.workReference,
        ...(Object.keys(draftMedia.modes).length ? { attachment_modes: draftMedia.modes } : {}),
        document_ids: mentions.filter(item => item.kind === "document").map(item => item.id),
        knowledge_base_ids: mentions.filter(item => item.kind === "knowledge_base").map(item => item.id),
        resource_ids: mentions.filter(item => item.kind === "resource").map(item => item.id) }),
    });
    try {
      const result = await submit().catch(error => { if (error instanceof ApiError) throw error; return submit(); });
      if (viewRef.current?.id === id && result.status === "accepted")
        setHeld(items => items.filter(item => item.id !== entry.id));
      if (viewRef.current?.id === id && result.status === "rejected" && result.error)
        updateHeldFromEvent("steering_rejected", { id: entry.id, error: result.error });
    } catch (error) {
      if (viewRef.current?.id === id && error instanceof ApiError && error.status < 500) {
        setHeld(items => items.filter(item => item.id !== entry.id));
        restoreHeld([entry], true);
        report(error);
      }
    }
  }

  async function editHeld(entry: HeldInput) {
    const id = conversation?.id;
    if (!id) return;
    if (entry.turn) {
      try {
        const result = await request<{ status: string }>(`/conversations/${id}/requests/${entry.turn}/steer/${entry.id}`, { method: "DELETE" });
        if (viewRef.current?.id !== id) return;
        setHeld(items => items.filter(item => item.id !== entry.id));
        if (result.status === "accepted") return;
      } catch (error) { report(error); return; }
    } else setHeld(items => items.filter(item => item.id !== entry.id));
    restoreHeld([entry], true);
    composerInput.current?.focus();
  }
  async function changeExtensions(value: ExtensionSelection) {
    if (!conversation) { setDraftExtensions({ scope: draftRouteKey, selected: value }); return; }
    const id = conversation.id;
    setExtensionBusy(true);
    try {
      const updated = await request<Conversation>(`/conversations/${id}/extensions`, {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value),
      });
      setConversation(current => current?.id === id ? { ...current, skill_ids: updated.skill_ids, mcp_server_ids: updated.mcp_server_ids } : current);
    } finally { setExtensionBusy(false); }
  }

  async function send(queued?: HeldInput) {
    const reference = queued ? queued.workReference : target;
    const input = queued?.text ?? question;
    const turnAttachments = queued ? queued.attachments ?? [] : attachments.ready;
    const turnMentionsDraft = queued ? queued.mentions ?? [] : documentMentions;
    const toolMedia = planAttachments(turnAttachments, selectedModel, true);
    const webSearch = resolveWebSearch(webMode, webAvailable, !toolMedia.error);
    const requiresTools = !!reference || webSearch === true || hasSelectedExtensions(selectedExtensions) || knowledgeMentionCount(turnMentionsDraft) > 0;
    let media = requiresTools ? toolMedia : planAttachments(turnAttachments, selectedModel);
    const sourceDraftKey = draftKey.current;
    if (
      sending.current || stopping.current || extensionBusy || !!conversationError ||
      modelLoading || !!modelError || thinkingStale || !modelOptions?.models.some(item => item.id === modelId && item.available) ||
      loading || libraryEntryBlocked ||
      (!queued && !hasQuestion && !turnAttachments.length) ||
      (queued && !input.trim() && !turnAttachments.length) || (!queued && attachments.blocked) ||
      (!queued && tooManyMentions) ||
      !!media.error || !!webUnavailableError ||
      conversation?.active_request_id
    )
      return;
    sending.current = true;
    setAsking(true);
    setPhase("处理中");
    setBrowserReconnecting(false);
    const currentEpoch = epoch.current;
    const { query, turnDraftMentions, turnDocumentMentions, turnKnowledgeBaseMentions, turnResourceMentions } =
      prepareTurn(input, turnMentionsDraft);
    const controller = new AbortController();
    let current = conversation;
    let active: Generation | null = null;
    let received = false;
    try {
      if (!current) {
        current = await request<Conversation>("/conversations", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(draftExtensions ?? (toolMedia.error ? noExtensions : {})),
          signal: controller.signal,
        });
        if (epoch.current !== currentEpoch) return;
        setConversation(current);
        viewRef.current = current;
        setDraftExtensions(choice => choice?.scope === sourceDraftKey ? null : choice);
        const nextDraftKey = draftPrefix + current.id;
        setThinkingOverride(choice => choice?.scope === sourceDraftKey ? { ...choice, scope: nextDraftKey } : choice);
        try { sessionStorage.setItem(draftPrefix + current.id, JSON.stringify(liveDraft.current)); } catch { /* Optional persistence. */ }
        try { sessionStorage.removeItem(sourceDraftKey); } catch { /* Optional persistence. */ }
        draftKey.current = nextDraftKey;
        surface.adopt(workScope(current.id));
        if (reader) reader.onCreated(current.id);
        else router.replace(`/?conversation=${encodeURIComponent(current.id)}`, {
          scroll: false,
        });
        if (hasSelectedExtensions(current)) {
          if (toolMedia.error) throw new Error(toolMedia.error);
          media = toolMedia;
        }
      }
      active = {
        controller,
        conversationId: current.id,
        requestId: queued?.id ?? crypto.randomUUID(),
        epoch: currentEpoch,
      };
      generation.current = active;
      draftSending.current = !queued;
      if (!queued) setQuestion("");
      follow.current = true;
      const pendingUser: Message = {
        id: `pending-${active.requestId}`,
        sequence: (current.messages.at(-1)?.sequence ?? -1) + 1,
        role: "user",
        content: query,
        attachments: turnAttachments,
        document_mentions: turnDocumentMentions,
        knowledge_base_mentions: turnKnowledgeBaseMentions,
        resource_mentions: turnResourceMentions,
        work_reference: reference,
        status: "completed",
        citations: [],
        traces: [],
        refused: false,
      };
      setConversation({
        ...current,
        messages: [...current.messages, pendingUser],
      });
      await streamRequest(
        `/conversations/${current.id}/messages`,
        {
          request_id: active.requestId,
          ...chatModelSelection(modelId, thinkingVersion, thinkingId),
          ...(webSearch !== undefined ? { web_search: webSearch } : {}),
          document_ids: turnDocumentMentions.map(item => item.id),
          knowledge_base_ids: turnKnowledgeBaseMentions.map(item => item.id),
          resource_ids: turnResourceMentions.map(item => item.id),
          work_reference: reference,
          ...(query ? { query } : {}), attachment_ids: turnAttachments.map(item => item.id),
          ...(Object.keys(media.modes).length ? { attachment_modes: media.modes } : {}),
        },
        controller.signal,
        (name, data) => {
          if (name === "submitted") {
            setConversation(item => item?.id === current!.id ? { ...item, active_request_id: active!.requestId } : item);
            received = true;
            if (!queued) try { sessionStorage.removeItem(draftPrefix + current!.id); } catch { /* Optional persistence. */ }
          }
          if (epoch.current !== currentEpoch || controller.signal.aborted)
            return;
          if (!reader && name === "tool_result") {
            const event = data as ToolEvent;
            const created = event.work_change;
            if (event.status === "completed" && created?.created) {
              const tab = workTab(account, created);
              if (tab) surface.open(tab);
            }
          }
          if (name === "submitted") {
            if (queued) setHeld(items => items.filter(item => item.id !== queued.id));
            else {
              draftSending.current = false;
              setMention(value => value?.reference === reference ? undefined : value);
              setDocumentMentions([]);
              attachments.reset(false);
            }
          }
          if (name === "browser_connection") setBrowserReconnecting((data as { reconnecting: boolean }).reconnecting);
          if (name === "model_recovering") setPhase(recoveryStatus(data));
          const phase = generationPhase(name, data);
          if (phase !== undefined) setPhase(phase);
          updateHeldFromEvent(name, data);
          if (name === "context") setContextInfo(current => acceptContextState(current, contextState(data as ContextResponse)));
          if (name === "context_error") setContextInfo(value => ({ ...value, status: "failed", error: (data as { message: string }).message }));
          if (name === "compaction") {
            const status = (data as ToolEvent).status;
            const update = data as { window_id?: string; context_revision?: number; summary?: string };
            setContextInfo(value => acceptContextState(value, { ...value,
              status: status === "running" ? "running" : status === "completed" ? "completed" : "failed",
              error: status === "failed" ? update.summary : undefined,
              windowId: update.window_id ?? value.windowId, contextRevision: update.context_revision ?? value.contextRevision }));
            setPhase(status === "running" ? "正在整理早期上下文…" : "正在继续回答…");
          }
          if (name === "message" || name === "done") {
            received = true;
          }
          setConversation((item) => {
            if (!item || item.id !== current!.id) return item;
            if (name === "message" || name === "done") {
              return {
                ...item,
                messages: upsert(item.messages, data as Message),
                active_request_id: name === "done" ? null : active!.requestId,
              };
            }
            const messages = item.messages.map(message => applyMessageEvent(message, active!.requestId, name, data));
            return { ...item, messages };
          });
        },
      );
    } catch (error) {
      if (!controller.signal.aborted && epoch.current === currentEpoch) {
        refreshThinkingConflict(error);
        report(error);
        if (!received && !queued) { setQuestion(value => value || query); setDocumentMentions(turnDraftMentions); }
      }
    } finally {
      if (epoch.current === currentEpoch) {
        if (current) {
          const saved = await reloadCurrent(current.id, currentEpoch);
          const acceptedRequestId = active?.requestId;
          if (!received && acceptedRequestId && saved?.messages.some(message => message.request_id === acceptedRequestId)) {
            if (queued) setHeld(items => items.filter(item => item.id !== queued.id));
            else { attachments.reset(false); setQuestion(text => text === query ? "" : text); }
          } else if (queued && !received) {
            setHeld(items => items.filter(item => item.id !== queued.id));
            restoreHeld([queued], true);
          }
        }
        generation.current = null;
        draftSending.current = false;
        sending.current = false;
        setAsking(false);
        setPhase("");
        setBrowserReconnecting(false);
        setContextAttempt(value => value + 1);
        setDrainAttempt(value => value + 1);
      }
      void refreshList();
    }
  }
  async function compact() {
    if (!conversation || sending.current || conversation.active_request_id || !selectedModel?.available || thinkingStale) return;
    const currentEpoch = epoch.current;
    const active: Generation = { controller: new AbortController(), conversationId: conversation.id,
      requestId: crypto.randomUUID(), epoch: currentEpoch };
    generation.current = active;
    sending.current = true;
    setAsking(true);
    setPhase("正在整理早期上下文…");
    setContextInfo(value => ({ ...value, status: "running" }));
    try {
      await streamRequest(`/conversations/${conversation.id}/compact`, {
        request_id: active.requestId, ...chatModelSelection(modelId, thinkingVersion, thinkingId),
      }, active.controller.signal, (name, data) => {
        if (epoch.current !== currentEpoch || active.controller.signal.aborted) return;
        if (name === "compaction") {
          const status = (data as ToolEvent).status;
          const update = data as { window_id?: string; context_revision?: number; summary?: string };
          setContextInfo(value => acceptContextState(value, { ...value,
            status: status === "running" ? "running" : status === "completed" ? "completed" : "failed",
            error: status === "failed" ? update.summary : undefined,
            windowId: update.window_id ?? value.windowId, contextRevision: update.context_revision ?? value.contextRevision }));
        }
        if (name === "context") setContextInfo(current => acceptContextState(current, contextState(data as ContextResponse)));
        if (name === "done") {
          const result = data as { status: string; error?: string };
          if (result.status === "failed") throw new Error(result.error || "整理未完成，原始上下文已保留");
        }
      });
    } catch (error) {
      if (!active.controller.signal.aborted && epoch.current === currentEpoch) {
        refreshThinkingConflict(error);
        setContextInfo(value => ({ ...value, status: "failed", error: error instanceof Error ? error.message : "整理失败" }));
        report(error);
      }
    } finally {
      if (epoch.current === currentEpoch) {
        generation.current = null; sending.current = false; setAsking(false); setPhase("");
        setContextAttempt(value => value + 1);
        await reloadCurrent(active.conversationId, currentEpoch);
      }
    }
  }
  async function rename() {
    const target = conversation;
    if (!target) return;
    setModalBusy(true);
    setModalError("");
    try {
      const updated = await updateConversation(target, { title: title.trim() });
      setConversation((item) =>
        item?.id === updated.id ? { ...item, ...updated } : item,
      );
      cache.current.delete(target.id);
      setEditing(false);
      void refreshList();
    } catch (error) {
      setModalError(error instanceof Error ? error.message : "重命名失败");
    } finally {
      setModalBusy(false);
    }
  }
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setNotice({ text: "已复制" });
    } catch {
      report(new Error("浏览器不允许访问剪贴板"));
    }
  }
  const running = asking || !!conversation?.active_request_id;
  const starting = !loading && !conversationError && !running && !conversation?.messages.length;
  function insertReference(reference?: MentionReference) {
    if (reference?.kind === "resource" && documentMentions.some(item =>
      item.kind === "resource" && item.id === reference.id)) return;
    const offset = composerInput.current?.selectionEnd ?? question.length;
    const before = question.slice(0, offset);
    const prefix = before && !/\s$/u.test(before) ? " " : "";
    const inserted = prefix + (reference ? `${mentionToken(reference)} ` : "@");
    const next = before + inserted + question.slice(offset);
    const position = offset + inserted.length;
    setQuestion(next);
    setCaret(position);
    setDocumentMentions(current => {
      const kept = pruneMentions(question, next, position, current);
      return reference ? [...kept, { ...reference, start: offset + prefix.length, end: position - 1 }] : kept;
    });
    if (reference?.kind === "knowledge_base") rememberLibrary(session.user.id, reference.id);
    insertionCaret.current = position;
  }
  // 在输入值写入后立即恢复插入点，避免连续输入落在引用前。
  useLayoutEffect(() => {
    const position = insertionCaret.current;
    if (position === null) return;
    insertionCaret.current = null;
    composerInput.current?.focus();
    composerInput.current?.setSelectionRange(position, position);
  });
  useLayoutEffect(() => {
    const input = composerInput.current;
    if (!input) return;
    const resize = () => {
      input.style.height = "auto";
      input.style.height = `${input.scrollHeight}px`;
    };
    resize();
    const observer = new ResizeObserver(resize);
    if (input.parentElement) observer.observe(input.parentElement);
    return () => observer.disconnect();
  }, [question, starting]);
  const activeTurn = conversation?.active_request_id ?? generation.current?.requestId;
  const draftReferencesDisabled = loading || (running && !conversation?.active_request_id);
  function addAttachmentFiles(files: File[]) {
    if (draftReferencesDisabled || modelLoading) return;
    const error = attachments.add(files, selectedModel);
    if (error) report(new Error(error));
  }
  const tooManyMentions = knowledgeMentionCount(documentMentions) > 8;
  const hasQuestion = libraryId
    ? mentionRanges(question, documentMentions).some(part => !part.mention && !!part.text.trim())
    : !!question.trim();
  const canFollowUp = !!conversation?.active_request_id && contextInfo.status !== "running"
    && (!!question.trim() || !!attachments.ready.length) && !attachments.blocked && !tooManyMentions
    && !draftMedia.error && !webUnavailableError;
  const startedAt = conversation?.messages.find(item => item.request_id === activeTurn)?.created_at;
  const elapsed = startedAt ? Math.max(0, Math.floor((clock - Date.parse(startedAt)) / 1000)) : 0;
  const drainInputs = useRef<() => void>(() => {});
  drainInputs.current = () => {
    if (stopping.current || sending.current || !conversation || loading || heldScope !== inputScope || !heldInputs.length) return;
    const accepted = new Set(conversation.messages.flatMap(message => message.display_blocks ?? [])
      .filter(block => block.type === "user").map(block => block.id));
    if (heldInputs.some(item => item.turn && accepted.has(item.id))) {
      setHeld(items => items.filter(item => !item.turn || !accepted.has(item.id)));
      return;
    }
    if (running) return;
    const dealtWith = heldInputs.filter(item => item.turn || conversation.messages.some(message => message.request_id === item.id));
    const origin = conversation.messages.findLast(message => message.role === "assistant");
    const restore = dealtWith.filter(item => item.turn && !accepted.has(item.id));
    if (origin?.status === "cancelled") restore.push(...heldInputs.filter(item => !item.turn && !item.immediate && !dealtWith.includes(item)));
    if (dealtWith.length || restore.length) {
      const removed = new Set([...dealtWith, ...restore].map(item => item.id));
      setHeld(items => items.filter(item => !removed.has(item.id)));
      if (restore.length) restoreHeld(restore);
      return;
    }
    const next = heldInputs[0];
    if (!next.turn && selectedModel?.available && !planAttachments(next.attachments ?? [], selectedModel).error) void send(next);
  };
  useEffect(() => {
    const timer = setTimeout(() => drainInputs.current(), 100);
    return () => clearTimeout(timer);
  }, [running, conversation, loading, held, heldScope, selectedModel, thinkingStale, webMode, webAvailable, drainAttempt]);
  useEffect(() => {
    if (!running) return;
    setClock(Date.now());
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return (
    <CloudComputerProvider
      scope={{ userId: session.user.id, conversationId: conversation?.id ?? null }}>
      {!reader && <><WorkspaceNavigation>
        <ConversationNavigation screen="chat" history={history} selected={conversationId ?? undefined}
          onNew={newChat} onLeave={saveDraft}
          onRename={item => { setTitle(item.title); setEditing(true); setModalError(""); setSidebar(false); }}
          onChange={(id, updated) => {
            cache.current.delete(id);
            if (updated) setConversation(current => current?.id === id ? { ...current, ...updated } : current);
            else if (conversation?.id === id) newChat();
          }} />
      </WorkspaceNavigation>
      <WorkspaceHeader title={conversation?.title || "新对话"} titleContent={conversation ? (
        <InlineConversationTitle title={conversation.title} busy={modalBusy} error={modalError} value={title}
          editing={editing} onStart={() => { setTitle(conversation.title); setEditing(true); setModalError(""); }}
          onChange={setTitle} onSave={() => void rename()} onCancel={() => { setEditing(false); }} />
      ) : undefined} actions={!starting && (hasDetails || inspector.open) &&
        <Tooltip content={inspector.open ? "隐藏对话侧栏" : "显示对话侧栏"}>
          <button type="button" className="icon-button" data-chat-inspector-trigger
            aria-label={inspector.open ? "隐藏对话侧栏" : "显示对话侧栏"}
            aria-expanded={inspector.open}
            aria-controls={inspector.open ? "chat-inspector" : undefined}
            onClick={togglePanel}>
            {inspector.open ? <PanelRightClose size={17} /> : <PanelRightOpen size={17} />}
          </button>
        </Tooltip>
      } />
      </>}
      {choosing && mention && <ConversationSearch libraries={libraries} recent={history.conversations} onClose={() => setChoosing(false)} onSelect={id => {
        setChoosing(false);
        try {
          const key = draftPrefix + id;
          const saved = JSON.parse(sessionStorage.getItem(key) || "{}");
          if (saved.mention) throw Error("该对话草稿已引用其他作品，请先处理原引用。");
          const merged = mergeHeldText({ text: saved.text ?? "", mentions: saved.mentions ?? [] },
            [{ id, text: question, mentions: documentMentions }], false);
          sessionStorage.setItem(key, JSON.stringify({ ...saved, ...merged, mention,
            attachments: [...(saved.attachments ?? []), ...attachments.ready] }));
          attachments.reset(false);
          setQuestion("");
          setDocumentMentions([]);
          setMention(undefined);
          transferTo.current = id;
          router.push(`/?conversation=${encodeURIComponent(id)}`, { scroll: false });
        } catch (error) { report(error); }
      }}/>}
      <WorkSurface newTab={() => surface.open(newWork(account, surface.work?.kind))}
        surface={{ ...surface, change, taskId, embedded: !!reader, mention: (value, text) => {
        if (text) setQuestion(old => [old, text].filter(Boolean).join("\n\n"));
        setMention(value);
        if (surface.layout === "hidden") surface.show("floating");
        requestAnimationFrame(() => composerInput.current?.focus());
      } }} starting={starting && !reader} running={running}>
        {conversationError && <div className="workspace-request-error" role="alert">
          <CircleAlert size={16} /><span>{conversationError}</span>
          <button className="secondary" onClick={() => setReloadAttempt(value => value + 1)}><RefreshCw size={15} />重试</button>
          <button className="secondary" onClick={newChat}><Plus size={15} />新建对话</button>
        </div>}
        <section
          className="chat-messages"
          aria-label="对话内容"
          ref={scrollArea}
          onScroll={() => {
            const area = scrollArea.current;
            if (area) {
              follow.current =
                area.scrollHeight - area.scrollTop - area.clientHeight < 100;
              setLatest(!follow.current);
            }
          }}
        >
          {loading ? (
            <WorkspaceSkeleton variant="messages" />
          ) : !conversation?.messages.length ? reader?.extension?.intro ?? null : (
            <div className="chat-transcript">
              {conversation.messages.map((message, index, messages) => (
                <Fragment key={message.id}>
                <ChatMessage message={message} conversationId={conversation.id} actions={reader ? {...actions,
                  openCitation: (citation, id) => reader.onCitation(citation,id,()=>actions.openCitation(citation,id))} : actions}
                  precedingReference={messages[index-1]?.role === "user" ? messages[index-1].work_reference : undefined}
                  highlighted={highlightedMessage === message.id}
                  onCopied={() => setNotice({ text: "已复制" })}
                  branching={branching} onBranch={() => void branch(conversation.id, message.id)}
                  onFeedback={feedback => setConversation(current => current?.id === conversation.id
                    ? { ...current, messages: current.messages.map(item => item.id === message.id ? { ...item, feedback } : item) }
                    : current)}
                />
                {conversation.compactions?.filter(item => item.after_sequence === message.sequence).map(item => (
                  <div key={item.id} className="conversation-compaction" role="note">
                    <Minimize2 size={14} aria-hidden="true" /><span>上下文已压缩</span>
                  </div>
                ))}
                </Fragment>
              ))}
            </div>
          )}
        </section>
        {latest && <div className="conversation-latest"><button type="button" onClick={() => {
          scrollArea.current?.scrollTo({ top: scrollArea.current.scrollHeight, behavior: "instant" });
          follow.current = true; setLatest(false);
        }}><ArrowDown size={14} />回到最新</button></div>}
        <div className="composer-area">
          {starting && !reader && !surface.work && <h2 className="composer-greeting">今天想完成什么？</h2>}
          {running && <div className="turn-status">
            <Loader2 size={15} className="spin" aria-hidden="true" />
            <span role="status">
              <ShimmeringText
                text={browserReconnecting ? "正在恢复对话连接…" : phase || "处理中"}
                color="var(--agent)"
                shimmeringColor="var(--muted)"
              />
            </span>
            {startedAt && <time>{Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, "0")}</time>}
            <button type="button" className="icon-button turn-stop" title="停止回答" aria-label="停止回答" onClick={() => void stop()}>
              <Square size={14} aria-hidden="true" />
            </button>
          </div>}
          {[...heldInputs.filter(item => item.turn && !conversation?.messages.some(message =>
            message.request_id === item.turn && message.display_blocks?.some(block => block.type === "user" && block.id === item.id))),
            ...heldInputs.filter(item => !item.turn)].map(item => {
            const ref = item.workReference;
            const summary = [ref && ("work_id" in ref ? `作品 v${ref.version}` : workLabel(ref)), item.text, ...(item.attachments ?? []).map(attachment => attachment.filename)].filter(Boolean).join(" · ");
            const requireTools = webMode === "on" || hasSelectedExtensions(selectedExtensions) || !!item.mentions?.length;
            const mediaError = !item.turn && selectedModel?.available
              ? webUnavailableError || planAttachments(item.attachments ?? [], selectedModel, requireTools).error : "";
            return <div className="turn-held-input" key={item.id}>
              <small>{item.error ? "未接纳" : item.turn ? "待补充" : "下一轮"}</small><span title={item.error ?? summary}>{summary}</span>
              {mediaError && <small role="status">{mediaError}</small>}
              <button type="button" className="text-button" onClick={() => void editHeld(item)}>取回编辑</button>
              {item.turn && item.turn === activeTurn && running && !item.error && <button type="button" className="text-button" onClick={() => void stop(item)}>中断并发送</button>}
            </div>;
          })}
          {modelError && <div className="model-status form-error" role="alert">
            <span>{modelError}</span><button className="text-button" onClick={() => setModelAttempt(value => value + 1)}><RefreshCw size={14} />重试</button>
          </div>}
          {!modelLoading && !modelError && modelOptions && !modelOptions.models.some(item => item.available) &&
            <p className="model-status" role="status">暂无可用模型，请联系站点管理员。</p>}
          {thinkingStale && <div className="model-status form-error" role="alert">
            <span>思考配置已更新，请确认当前设置。</span>
            <button type="button" className="text-button" disabled={modelLoading || !!modelError} onClick={() => setThinkingStale(false)}>
              确认设置
            </button>
          </div>}
          <form
            className={`composer${dragging ? " attachment-dragging" : ""}`}
            onDragOver={event => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); setDragging(true); } }}
            onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false); }}
            onDrop={event => {
              event.preventDefault(); setDragging(false);
              addAttachmentFiles(Array.from(event.dataTransfer.files));
            }}
            onSubmit={(event) => {
              event.preventDefault();
              if (running) { if (canFollowUp) void holdInput("steer"); }
              else void send();
            }}
          >
            {mention && target && <div className="work-reference">
              {"work_id" in target ? <button type="button" className="text-button" title={mention.label}
                onClick={() => { const tab = workTab(account, target); if (tab) surface.open(tab); }}>
                <span>{mention.label}</span> · v{target.version}</button> :
                <span className="audio-intent" title={mention.label}>{mention.label}</span>}
              <button type="button" aria-label="取消本条消息的作品引用" onClick={() => setMention(undefined)}><X size={14}/></button>
              {!conversationId && !conversation && <button type="button" className="text-button"
                disabled={asking || attachments.blocked}
                onClick={() => setChoosing(true)}>选择已有对话</button>}
            </div>}
            <DraftAttachments items={attachments.items} disabled={draftReferencesDisabled} modes={draftMedia.modes}
              onRemove={attachments.remove} onRetry={item => void attachments.retry(item)} />
            {attachments.limitError && <p className="chat-attachment-warning" role="alert">{attachments.limitError}</p>}
            {libraryEntryBlocked && <p className="chat-attachment-warning" role="status">
              {libraryLoading ? "正在确认知识库…" : libraryError ? "暂时无法确认知识库，请刷新后重试。" : "该知识库不可用于问答，可新建普通对话。"}
            </p>}
            {tooManyMentions && <p className="chat-attachment-warning" role="alert">每条消息最多提及 8 项知识库和文档。</p>}
            {!modelLoading && (!reader?.extension || selectedModel?.available) && (draftMedia.error || webUnavailableError) &&
              <p className="chat-attachment-warning" role="alert">{draftMedia.error || webUnavailableError}</p>}
            {selectedModel?.available && !acceptsAttachments(selectedModel) && !draftMedia.error && !attachments.items.length &&
              <p className="chat-attachment-warning" role="status">当前思考设置仅支持工作区引用。如需直接读取附件，请切换档位或模型。</p>}
            <DocumentMentionMenu key={`mentions:${session.user.id}:${conversation?.id ?? "draft"}`} ref={mentionMenu}
              draft={question} caret={caret} disabled={draftReferencesDisabled || extensionBusy}
              supportsTools={toolsFit}
              selected={documentMentions} input={composerInput} onActive={updateMentionState}
              onChoose={(item, start, end) => {
                if (item.kind !== "resource") rememberLibrary(session.user.id, item.kind === "document" ? item.knowledge_base_id : item.id);
                const token = mentionToken(item);
                const tail = question.slice(end);
                const inserted = `${token} `;
                const value = question.slice(0, start) + inserted + tail;
                const nextCaret = start + inserted.length;
                setQuestion(value); setCaret(nextCaret);
                setDocumentMentions(current => [...pruneMentions(question, value, nextCaret, current),
                  { ...item, start, end: start + token.length }]);
                insertionCaret.current = nextCaret;
              }} />
            <ExtensionSlashMenu key={`extensions:${session.user.id}:${conversation?.id ?? "draft"}`} ref={slashMenu}
              compactDisabled={contextLoading || modelLoading || !!contextError || !!modelError || !!conversationError || thinkingStale || !conversation || !selectedModel?.available || !contextInfo.eligible || contextInfo.status === "running"}
              onCompact={() => setCompactRequest(value => value + 1)}
              draft={question} caret={caret} input={composerInput} disabled={running || loading || extensionBusy || mentionState.open}
              supportsTools={toolsFit} selection={selectedExtensions}
              onActive={updateSlashState} onChange={changeExtensions} onInsert={(value, position) => {
                setDocumentMentions(items => pruneMentions(question, value, position, items));
                setQuestion(value); setCaret(position);
                insertionCaret.current = position;
              }} />
            <div className={`composer-input-shell${documentMentions.length ? " has-document-mentions" : ""}`}>
              {!!documentMentions.length && <div className="composer-mention-overlay" aria-hidden="true">
                {mentionRanges(question, documentMentions).map((part, partIndex) => part.mention
                  ? <span key={`${part.mention.id}-${partIndex}`} className="composer-mention-link">{part.text}</span>
                  : <Fragment key={partIndex}>{part.text}</Fragment>)}
                {"\u200b"}
              </div>}
            <textarea
              ref={composerInput}
              aria-label="发送消息"
              aria-autocomplete={activeComposerMenu.open ? "list" : undefined}
              aria-controls={activeComposerMenu.open ? (mentionState.open ? "composer-document-options" : "composer-extension-options") : undefined}
              aria-activedescendant={activeComposerMenu.option}
              placeholder={running ? "补充当前任务…" : "描述任务，@ 引用资料，/ 使用命令"}
              rows={2}
              value={question}
              disabled={loading || extensionBusy || libraryEntryBlocked}
              onChange={(event) => { const value = event.target.value; const position = event.target.selectionStart; setQuestion(value); setCaret(position); setDocumentMentions(items => pruneMentions(question, value, position, items)); }}
              onSelect={event => setCaret(event.currentTarget.selectionStart)}
              onScroll={event => { const overlay = event.currentTarget.parentElement?.querySelector<HTMLElement>(".composer-mention-overlay"); if (overlay) overlay.scrollTop = event.currentTarget.scrollTop; }}
              onPaste={event => {
                const files = Array.from(event.clipboardData?.files ?? []);
                if (!files.length) return;
                event.preventDefault();
                addAttachmentFiles(files);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (mentionMenu.current?.keyDown(event) || slashMenu.current?.keyDown(event)) return;
                if (event.key === "Escape" && running) { event.preventDefault(); void stop(); return; }
                if (event.key === "Tab" && !event.shiftKey && canFollowUp) {
                  event.preventDefault(); void holdInput("queue"); return;
                }
                if (
                  event.key === "Enter" &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
            />
            </div>
            <div className="composer-footer">
              <AttachmentButton key={draftRouteKey} disabled={draftReferencesDisabled || modelLoading || libraryEntryBlocked || extensionBusy}
                mention={() => insertReference()}
                select={({ id, path, content_type, size_bytes }) => insertReference({
                  kind: "resource", id, path, filename: path.split("/").at(-1) || path, content_type, size_bytes,
                })} add={addAttachmentFiles} />
              <ExtensionPicker disabled={running || loading || extensionBusy} supportsTools={toolsFit}
                selection={selectedExtensions} onChange={changeExtensions}
                web={{ active: webMode === "on" || autoWebActive, status: webStatus, retry: webFailed && webMode !== "on",
                  disabled: webMode !== "on" && !webFailed && (!webAvailable || !toolsFit),
                  toggle: () => webFailed && webMode !== "on" ? setWebAttempt(value => value + 1)
                    : setWebMode(webMode === "on" || autoWebActive ? "off" : "on") }} />
              {!starting && <ConversationContextControl state={contextInfo} loading={contextLoading || modelLoading || loading}
                compactRequest={compactRequest}
                modelSelected={!!selectedModel} loadError={modelError || contextError || conversationError}
                disabled={running || loading || modelLoading || thinkingStale || !conversation || !selectedModel?.available}
                onRetry={() => {
                  if (modelError) setModelAttempt(value => value + 1);
                  else if (conversationError) setReloadAttempt(value => value + 1);
                  else setContextAttempt(value => value + 1);
                }} onCompact={() => void compact()} />}
              <RequestModelPicker models={modelOptions?.models ?? []} modelId={modelId} thinking={thinking}
                loading={modelLoading} disabled={running || loading || modelLoading || !!modelError}
                onModelChange={id => {
                  if (id === modelId) return;
                  setModelId(id); setThinkingOverride(null); setThinkingStale(false);
                }} onThinkingChange={id => {
                  setThinkingOverride(id && id !== thinking.defaultOption?.id
                    ? { scope: draftRouteKey, modelId, version: thinkingVersion, optionId: id } : null);
                }} />
              {running ? (
                <div className="turn-input-actions">
                  {canFollowUp && <>
                    <button className="text-button" type="button" onClick={() => void holdInput("interrupt")}>中断并发送</button>
                    <button className="text-button" type="button" onClick={() => void holdInput("queue")}>排到下一轮</button>
                  </>}
                  <Motion.button className="send-button" type="submit" aria-label="补充当前回答" title="补充当前回答" disabled={!canFollowUp} {...springPress}>
                    <ArrowUp size={18} />
                  </Motion.button>
                </div>
              ) : (
                <Motion.button
                  key="send"
                  className="send-button"
                  title="发送问题"
                  aria-label="发送问题"
                  disabled={
                    (!hasQuestion && !attachments.ready.length) || libraryEntryBlocked || attachments.blocked || tooManyMentions ||
                    !!draftMedia.error || !!webUnavailableError ||
                    loading || extensionBusy || !!conversationError || modelLoading || !!modelError || thinkingStale ||
                    !modelOptions?.models.some(item => item.id === modelId && item.available)
                  }
                  type="submit"
                  {...springPress}
                >
                  <ArrowUp size={18} />
                </Motion.button>
              )}
            </div>
          </form>
          {starting && !reader && !surface.work && !question && !attachments.items.length && !libraryEntryBlocked && !extensionBusy &&
            <ComposerRecent user={session.user.id} libraries={libraryLoading || libraryError ? [] : libraries}
              conversations={history.conversations} onChoose={({ id, name }) => insertReference({ kind: "knowledge_base", id, name })} />}
          {!starting && <div className="composer-meta">
            <span>AI 回答仅供参考，请核对来源</span>
          </div>}
        </div>
      </WorkSurface>
      <AnimatePresence>
        {notice && (
          <Motion.div
            className={`toast ${notice.error ? "error" : ""}`}
            role={notice.error ? "alert" : "status"}
            initial={{ opacity: 0, y: 20, scale: 0.94 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 10, scale: 0.96 }}
            transition={springToast}
          >
            {notice.error ? <CircleAlert size={16} /> : <Check size={16} />}
            <span>{notice.text}</span>
            <button
              className="icon-button"
              aria-label="关闭通知"
              onClick={() => setNotice(null)}
            >
              <X size={15} />
            </button>
          </Motion.div>
        )}
      </AnimatePresence>
      {panel}
    </CloudComputerProvider>
  );
}
