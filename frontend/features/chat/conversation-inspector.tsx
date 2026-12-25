import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ChevronLeft, ChevronRight, ExternalLink, FileText, Globe, Monitor, Search } from "lucide-react";
import { request } from "../../lib/http/api";
import { WorkspaceInspector, useWorkspaceInspector } from "../workspace/workspace-shell";
import { PreviewSurface } from "../cloud-computer/cloud-preview";
import { AnimatePresence, Motion, springChoice } from "../../components/ui/motion";
import type { Citation, Trace } from "./message-types";
import type { Conversation } from "./conversation-types";
import { transition as motionTransition } from "@animate-ui/react/utils/motion";
import * as Tabs from "../../components/ui/tabs";
import { RETRIEVAL_MODES, TraceInspector } from "../knowledge/retrieval/retrieval-panel";

export function useConversationInspector(conversationId: string | null, conversation: Conversation | null) {
  const inspector = useWorkspaceInspector();
  const [preview, setPreview] = useState<{ citation: Citation; messageId: string } | null>(null);
  const [cloudPreviewId, setCloudPreviewId] = useState<string | null>(null);
  const cloudPreviewTrigger = useRef<HTMLElement | null>(null);
  const [selectedCitationKey, setSelectedCitationKey] = useState<string | null>(null);
  const [citationState, setCitationState] = useState<{ state: string; url?: string } | null>(null);
  const [citationAttempt, setCitationAttempt] = useState(0);
  const [inspectorTab, setInspectorTab] = useState<"preview" | "citations" | "traces">("citations");
  const citedConversationId = conversationId;
  useEffect(() => {
    setCitationState(null);
    if (!preview || !citedConversationId) return;
    const controller = new AbortController();
    void request<{ state: string; url?: string }>(
      `/conversations/${citedConversationId}/messages/${preview.messageId}/citations/${preview.citation.chunk_id}`,
      { signal: controller.signal },
    ).then((result) => {
      if (!controller.signal.aborted) setCitationState(result);
    }).catch(() => {
      if (!controller.signal.aborted) setCitationState({ state: "unknown" });
    });
    return () => controller.abort();
  }, [preview, citedConversationId, citationAttempt]);
  const [trace, setTrace] = useState<Trace | null>(null);
  const citationRows = useMemo(() => (conversation?.messages ?? []).flatMap(message =>
    message.role === "assistant" ? message.citations.map(citation => ({ message, citation })) : []),
  [conversation?.messages]);
  const webSourceRows = useMemo(() => (conversation?.messages ?? []).flatMap(message =>
    message.role === "assistant" ? (message.web_sources ?? []).map(source => ({ message, source })) : []),
  [conversation?.messages]);
  const traceRows = useMemo(() => (conversation?.messages ?? []).flatMap(message =>
    message.role === "assistant" ? message.traces.map(item => ({ message, item })) : []),
  [conversation?.messages]);
  const [traceSummaries, setTraceSummaries] = useState<Record<string, {
    query: string;
    retrieval_mode: string;
    result_count: number;
  }>>({});
  useEffect(() => {
    if (!inspector.open) return;
    const missing = traceRows
      .map(row => row.item.id)
      .filter(id => !(id in traceSummaries));
    if (!missing.length) return;
    const controller = new AbortController();
    for (const id of new Set(missing)) {
      void request<{
        id: string;
        query: string;
        retrieval_mode: string;
        result_count: number;
      }>(`/traces/${id}`, { signal: controller.signal })
        .then(data => {
          if (controller.signal.aborted) return;
          setTraceSummaries(current => current[id] ? current : {
            ...current,
            [id]: {
              query: data.query,
              retrieval_mode: data.retrieval_mode,
              result_count: data.result_count,
            },
          });
        })
        .catch(() => {});
    }
    return () => controller.abort();
  }, [inspector.open, traceRows, traceSummaries]);
  const cloudPreviewRows = useMemo(() => {
    const rows = (conversation?.messages ?? []).flatMap(message => message.role === "assistant"
      ? (message.tool_events ?? []).flatMap(item => item.preview ? [{ message, preview: item.preview }] : []) : []);
    return [...new Map(rows.map(row => [row.preview.id, row])).values()];
  }, [conversation?.messages]);
  const hasCloudPreview = cloudPreviewRows.length > 0 || !!cloudPreviewId;
  const hasDetails = Boolean(citationRows.length || webSourceRows.length || traceRows.length || cloudPreviewRows.length);
  useEffect(() => {
    inspector.setOpen(!inspector.compact && hasDetails);
  }, [conversationId, hasDetails, inspector.compact, inspector.setOpen]);
  useEffect(() => {
    if (!hasCloudPreview && inspectorTab === "preview") {
      setInspectorTab("citations");
      inspector.setMode("text");
    }
  }, [hasCloudPreview, inspectorTab, inspector.setMode]);
  const activeCitationIndex = useMemo(() => preview
    ? citationRows.findIndex(row => row.message.id === preview.messageId && row.citation.chunk_id === preview.citation.chunk_id)
    : -1, [citationRows, preview]);
  const activeTraceIndex = useMemo(() => trace
    ? traceRows.findIndex(row => row.item.id === trace.id)
    : -1, [traceRows, trace]);
  function openCitation(citation: Citation, messageId: string) {
    setCloudPreviewId(null);
    setSelectedCitationKey(`${messageId}:${citation.chunk_id}`);
    setPreview({ citation, messageId });
    setTrace(null);
    setInspectorTab("citations");
    inspector.setMode("text");
    inspector.setOpen(true);
  }
  function openTrace(item: Trace) {
    setCloudPreviewId(null);
    setPreview(null);
    setTrace(item);
    setInspectorTab("traces");
    inspector.setMode("text");
    inspector.setOpen(true);
  }
  function openCloudPreview(id: string, trigger?: HTMLElement | null) {
    cloudPreviewTrigger.current = trigger ?? null;
    setCloudPreviewId(id);
    setPreview(null);
    setTrace(null);
    setInspectorTab("preview");
    inspector.setMode("preview");
    inspector.setOpen(true);
  }
  function closeCloudPreview() {
    setCloudPreviewId(null);
    requestAnimationFrame(() => {
      if (cloudPreviewTrigger.current?.isConnected) cloudPreviewTrigger.current.focus();
    });
  }
  useEffect(() => {
    const show = (event: Event) => {
      const detail = (event as CustomEvent<{ id: string; trigger?: HTMLElement }>).detail;
      openCloudPreview(detail.id, detail.trigger);
    };
    window.addEventListener("zhiku:preview", show);
    return () => window.removeEventListener("zhiku:preview", show);
  }, [inspector.setMode, inspector.setOpen]);
  useEffect(() => {
    if (!cloudPreviewId || inspectorTab !== "preview") return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      const dialogs = [...document.querySelectorAll<HTMLElement>('[role="dialog"][data-state="open"]')];
      if (dialogs.some(dialog => !dialog.querySelector("#chat-inspector"))) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      closeCloudPreview();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [cloudPreviewId, inspectorTab]);

  function clearDetail() {
    setPreview(null);
    setTrace(null);
  }
  function resetInspector() {
    clearDetail();
    setCloudPreviewId(null);
    setSelectedCitationKey(null);
  }
  const panel = (
    <WorkspaceInspector>
      <section id="chat-inspector" className="chat-inspector" aria-label="对话详情">
        <Tabs.Root className="chat-inspector-tabs-root" value={inspectorTab}
          onValueChange={value => {
            if (value !== "preview" && value !== "citations" && value !== "traces") return;
            setInspectorTab(value as "preview" | "citations" | "traces");
            inspector.setMode(value === "preview" ? "preview" : "text");
            setPreview(null);
            setTrace(null);
          }}>
          <div className="chat-inspector-toolbar">
            {preview ? <>
              <button type="button" className="chat-inspector-back" onClick={() => setPreview(null)}>
                <ArrowLeft size={15} />全部引用
              </button>
              <div className="chat-inspector-toolbar-nav" aria-label="切换引用">
                <span className="chat-inspector-context">
                  {Math.max(1, activeCitationIndex + 1)} / {Math.max(1, citationRows.length)}
                </span>
                {citationRows.length > 1 && <>
                  <button type="button" className="icon-button chat-inspector-step"
                    aria-label="上一条引用"
                    disabled={activeCitationIndex <= 0}
                    onClick={() => {
                      const row = citationRows[activeCitationIndex - 1];
                      if (row) openCitation(row.citation, row.message.id);
                    }}>
                    <ChevronLeft size={15} />
                  </button>
                  <button type="button" className="icon-button chat-inspector-step"
                    aria-label="下一条引用"
                    disabled={activeCitationIndex < 0 || activeCitationIndex >= citationRows.length - 1}
                    onClick={() => {
                      const row = citationRows[activeCitationIndex + 1];
                      if (row) openCitation(row.citation, row.message.id);
                    }}>
                    <ChevronRight size={15} />
                  </button>
                </>}
              </div>
            </> : trace ? <>
              <button type="button" className="chat-inspector-back" onClick={() => setTrace(null)}>
                <ArrowLeft size={15} />全部检索记录
              </button>
              <div className="chat-inspector-toolbar-nav" aria-label="切换检索记录">
                <span className="chat-inspector-context">
                  {traceRows.length > 1
                    ? `${Math.max(1, activeTraceIndex + 1)} / ${traceRows.length}`
                    : `回答 ${traceRows[activeTraceIndex]?.message.sequence ?? ""}`}
                </span>
                {traceRows.length > 1 && <>
                  <button type="button" className="icon-button chat-inspector-step"
                    aria-label="上一条检索记录"
                    disabled={activeTraceIndex <= 0}
                    onClick={() => {
                      const row = traceRows[activeTraceIndex - 1];
                      if (row) openTrace(row.item);
                    }}>
                    <ChevronLeft size={15} />
                  </button>
                  <button type="button" className="icon-button chat-inspector-step"
                    aria-label="下一条检索记录"
                    disabled={activeTraceIndex < 0 || activeTraceIndex >= traceRows.length - 1}
                    onClick={() => {
                      const row = traceRows[activeTraceIndex + 1];
                      if (row) openTrace(row.item);
                    }}>
                    <ChevronRight size={15} />
                  </button>
                </>}
              </div>
            </> : <Tabs.List className={`chat-inspector-tabs${hasCloudPreview ? " has-cloud-tab" : ""}`} aria-label="对话详情类型">
              {hasCloudPreview && (
                <Tabs.Trigger value="preview" className="chat-inspector-tab-cloud">
                  <Monitor size={14} aria-hidden="true" />云电脑
                  {cloudPreviewRows.length > 0 && <span>{cloudPreviewRows.length}</span>}
                </Tabs.Trigger>
              )}
              <Tabs.Trigger value="citations">
                引用<span>{citationRows.length + webSourceRows.length}</span>
              </Tabs.Trigger>
              <Tabs.Trigger value="traces">
                检索记录<span>{traceRows.length}</span>
              </Tabs.Trigger>
            </Tabs.List>}
          </div>
          <Tabs.Content value="preview" className="chat-inspector-body chat-inspector-preview-body">
            {cloudPreviewId ? <PreviewSurface key={cloudPreviewId} id={cloudPreviewId} onClose={closeCloudPreview} />
              : cloudPreviewRows.length ? <section className="chat-inspector-group" aria-label="云电脑预览">
                {cloudPreviewRows.map(({ message, preview: item }) => (
                  <button type="button" className="chat-inspector-item" key={item.id}
                    onClick={event => openCloudPreview(item.id, event.currentTarget)}>
                    <Monitor size={16} aria-hidden="true" />
                    <span className="chat-inspector-item-copy"><strong>{item.name}</strong><small>{item.summary || `回答 ${message.sequence}`}</small></span>
                    <ChevronRight size={14} className="chat-inspector-item-arrow" aria-hidden="true" />
                  </button>
                ))}
              </section> : <p className="chat-inspector-empty">暂无云电脑预览</p>}
          </Tabs.Content>
          <Tabs.Content value="citations" className="chat-inspector-body">
            {preview ? (
              <Motion.div key={`preview-${preview.messageId}-${preview.citation.chunk_id}`}
                className="chat-inspector-detail"
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}>
                <div className="chat-inspector-reference-card">
                  <div className="chat-inspector-reference-heading">
                    <FileText size={17} aria-hidden="true" />
                    <div className="chat-inspector-reference-title">
                      <h3 title={preview.citation.filename}>{preview.citation.filename}</h3>
                      <p>
                        {[
                          preview.citation.knowledge_base_name,
                          preview.citation.page_number ? `第 ${preview.citation.page_number} 页` : "",
                          preview.citation.heading_path || "",
                          `回答 ${citationRows[activeCitationIndex]?.message.sequence ?? ""}`,
                        ].filter(Boolean).join(" · ")}
                      </p>
                    </div>
                  </div>
                  <div className="chat-inspector-reference-action">
                    <AnimatePresence mode="wait" initial={false}>
                      <Motion.div key={citationState?.state ?? "checking"} className="chat-inspector-status-motion"
                        initial={{ opacity: 0, y: 2 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -2 }}
                        transition={motionTransition.fade}>
                        {citationState?.state === "changed" ? <p className="chat-inspector-status" role="status">原文已变化</p>
                          : citationState?.state === "unavailable" ? <p className="chat-inspector-status" role="status">原文不可用</p>
                          : citationState?.state === "unknown" ? <div className="chat-inspector-status-row">
                            <p className="chat-inspector-status" role="status">无法确认原文状态</p>
                            <button type="button" className="text-button" onClick={() => setCitationAttempt(value => value + 1)}>重试</button>
                          </div>
                          : citationState?.url ? <a className="chat-inspector-original" href={citationState.url}>
                            <ExternalLink size={13} />查看当前原件</a>
                          : <p className="chat-inspector-status" role="status">正在核对原文</p>}
                      </Motion.div>
                    </AnimatePresence>
                  </div>
                </div>
                <section className="chat-inspector-excerpt">
                  <h4>原文摘录</h4>
                  <blockquote className="chat-inspector-quote">{preview.citation.text}</blockquote>
                </section>
              </Motion.div>
            ) : (
              <div className="chat-inspector-list-view">
                {!citationRows.length && !webSourceRows.length && <p className="chat-inspector-empty">暂无引用</p>}
                {!!citationRows.length && <section className="chat-inspector-group" aria-label="知识库引用">
                  <h3>知识库</h3>
                  {citationRows.map(({ message, citation }, idx) => (
                    <Motion.button type="button" className={`chat-inspector-item${selectedCitationKey === `${message.id}:${citation.chunk_id}` ? " is-selected" : ""}`}
                      key={`${message.id}:${citation.chunk_id}`}
                      {...springChoice}
                      onClick={() => openCitation(citation, message.id)}>
                      <span className="chat-inspector-badge">{idx + 1}</span>
                      <span className="chat-inspector-item-copy">
                        <strong title={citation.filename}>{citation.filename}</strong>
                        <small>{citation.knowledge_base_name}
                          {citation.page_number ? ` · 第 ${citation.page_number} 页` : ""}
                          {` · 回答 ${message.sequence}`}
                        </small>
                      </span>
                      <ChevronRight size={14} className="chat-inspector-item-arrow" aria-hidden="true" />
                    </Motion.button>
                  ))}
                </section>}
                {!!webSourceRows.length && <section className="chat-inspector-group" aria-label="网页引用">
                  <h3>网页</h3>
                  {webSourceRows.map(({ message, source }) => (
                    <a className="chat-inspector-item" key={`${message.id}:${source.source_id}`}
                      href={source.url} target="_blank" rel="noopener noreferrer">
                      <Globe size={16} aria-hidden="true" />
                      <span className="chat-inspector-item-copy">
                        <strong title={source.title}>{source.title}</strong>
                        <small>{source.site_name || "网页来源"} · 回答 {message.sequence}</small>
                      </span>
                      <ExternalLink size={14} className="chat-inspector-item-arrow" aria-hidden="true" />
                    </a>
                  ))}
                </section>}
              </div>
            )}
          </Tabs.Content>
          <Tabs.Content value="traces" className="chat-inspector-body">
            {trace ? (
              <Motion.div key={`trace-${trace.id}`}
                className="chat-inspector-detail"
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}>
                <TraceInspector
                  traceId={trace.id}
                  knowledgeBaseId={trace.knowledge_base_id}
                  knowledgeBaseName={trace.knowledge_base_name}
                  userFacing
                  onSelectChunk={chunkId => {
                    const match = citationRows.find(row => row.citation.chunk_id === chunkId);
                    if (match) openCitation(match.citation, match.message.id);
                  }}
                />
              </Motion.div>
            ) : !traceRows.length ? <p className="chat-inspector-empty">暂无检索记录</p> : (
              <section className="chat-inspector-group" aria-label="检索记录">
                {traceRows.map(({ message, item }, idx) => {
                  const summary = traceSummaries[item.id];
                  const primaryText = summary?.query?.trim() || item.knowledge_base_name || `检索记录 ${idx + 1}`;
                  const secondaryParts = [
                    summary?.query ? item.knowledge_base_name : "",
                    summary ? (RETRIEVAL_MODES[summary.retrieval_mode] ?? summary.retrieval_mode) : "",
                    summary ? `召回 ${summary.result_count} 条` : "",
                    `回答 ${message.sequence}`,
                  ].filter(Boolean);
                  return (
                    <Motion.button type="button" className="chat-inspector-item"
                      key={`${message.id}:${item.id}`} {...springChoice} onClick={() => openTrace(item)}>
                      <span className="chat-inspector-icon-badge" aria-hidden="true">
                        <Search size={13} />
                      </span>
                      <span className="chat-inspector-item-copy">
                        <strong title={primaryText}>{primaryText}</strong>
                        <small>{secondaryParts.join(" · ")}</small>
                      </span>
                      <ChevronRight size={14} className="chat-inspector-item-arrow" aria-hidden="true" />
                    </Motion.button>
                  );
                })}
              </section>
            )}
          </Tabs.Content>
        </Tabs.Root>
      </section>
    </WorkspaceInspector>
  );
  return { clearDetail, resetInspector, openCitation, openTrace, panel };
}
