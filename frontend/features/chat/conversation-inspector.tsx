import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ChevronLeft, ChevronRight, ExternalLink, FileText, Globe, Monitor, Search, X } from "lucide-react";
import { request } from "../../lib/http/api";
import { Tooltip } from "../../components/ui/tooltip";
import { WorkspaceInspector, useWorkspaceInspector } from "../workspace/workspace-shell";
import { PreviewSurface } from "../cloud-computer/cloud-preview";
import { TraceInspector } from "../knowledge/retrieval/retrieval-panel";
import { FilePreview } from "../resources/resource-preview";
import { MarkdownExcerpt } from "../resources/document-reader";
import { activityFiles, activityItem } from "./conversation-display";
import type { Citation, Message, Trace } from "./message-types";
import type { Conversation } from "./conversation-types";

type View =
  | { kind: "all" }
  | { kind: "sources"; messageId: string }
  | { kind: "citation"; messageId: string; chunk: string }
  | { kind: "trace"; messageId: string; trace: Trace }
  | { kind: "cloud"; id: string }
  | { kind: "file"; id: string; name: string }
  | { kind: "original"; id: string; name: string; page?: number };
const titles = { all: "对话资料", sources: "本轮来源", citation: "引用原文", trace: "检索记录",
  cloud: "云电脑", file: "文件预览", original: "原文件" };

type Origin = { element: HTMLElement; selector?: string };

function locate(origin: Origin | null) {
  if (origin?.element.isConnected) return origin.element;
  return origin?.selector ? document.querySelector<HTMLElement>(origin.selector) : null;
}

// 正文在侧栏开合时重新折行，以触发位置为锚点，不覆盖用户随后主动的滚动。
function alignReading(target: HTMLElement | null, top?: number) {
  const area = target?.closest(".chat-messages");
  if (!area || !target || top === undefined) return;
  const bounds = area.getBoundingClientRect();
  if (top < bounds.top || top > bounds.bottom) return;
  area.scrollBy({ top: target.getBoundingClientRect().top - top, behavior: "instant" });
}

function collectTurns(messages: Message[]) {
  let question = "";
  return messages.flatMap(message => {
    if (message.role === "user") { question = message.content; return []; }
    const events = message.tool_events ?? [];
    const files = activityFiles(events.map(event => activityItem(event))).filter(file => file.availability !== "missing");
    const previews = new Map(events.flatMap(event => event.preview ? [[event.preview.id, event.preview] as const] : []));
    if (!files.length && !previews.size && !message.citations.length && !message.web_sources?.length && !message.traces.length) return [];
    return [{ question: question.trim() || `回答 ${message.sequence}`, message, files, previews }];
  }).reverse();
}

function metadata(citation: Citation) {
  return [citation.knowledge_base_name, citation.page_number && `第 ${citation.page_number} 页`,
    citation.version_number && `版本 ${citation.version_number}`, citation.content_origin === "ai_assisted" && "AI 辅助生成"]
    .filter(Boolean).join(" · ");
}

function Turn({ turn, all, push }: {
  turn: ReturnType<typeof collectTurns>[number]; all: boolean; push: (view: View) => void;
}) {
  const { message, files, previews, question } = turn;
  const messageId = message.id;
  return <section className="inspector-turn">
    <h3 title={question}>{question}</h3>
    {all && files.map(file => <button key={file.id} onClick={() => push({ kind: "file", id: file.id, name: file.path })}>
      <FileText size={16} /><span>{file.path.split("/").pop()}<small>生成文件</small></span>
    </button>)}
    {all && [...previews.values()].map(item => <button key={item.id} onClick={() => push({ kind: "cloud", id: item.id })}>
      <Monitor size={16} /><span>{item.name}<small>{item.summary || "云电脑"}</small></span>
    </button>)}
    {message.citations.map((citation, i) => <button key={citation.chunk_id}
      onClick={() => push({ kind: "citation", messageId, chunk: citation.chunk_id })}>
      <span>{i + 1}</span><span>{citation.filename}<small>{metadata(citation)}</small></span>
    </button>)}
    {message.web_sources?.map(source => <a key={source.source_id} href={source.url} target="_blank" rel="noopener noreferrer">
      <Globe size={16} /><span>{source.title}<small>{source.site_name || "网页来源"}</small></span><ExternalLink size={14} />
    </a>)}
    {message.traces.map((trace, i) => <button key={trace.id} onClick={() => push({ kind: "trace", messageId, trace })}>
      <Search size={16} /><span>{trace.knowledge_base_name} · 检索记录 {message.traces.length > 1 && i + 1}</span><ChevronRight size={14} />
    </button>)}
  </section>;
}

type Resolution = { state: string; document_id?: string; page_number?: number };

function Excerpt({ citation, path, push, sources }: {
  citation: Citation; path: string; push: (view: View) => void; sources: () => void;
}) {
  const [result, setResult] = useState<Resolution>();
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let controller: AbortController | undefined;
    function check(background = false) {
      controller?.abort();
      if (!background) setResult(undefined);
      if (document.hidden) return;
      controller = new AbortController();
      const { signal } = controller;
      void request<Resolution>(path, { signal }).then(value => {
        if (!signal.aborted) setResult(value);
      }).catch(() => { if (!signal.aborted) setResult({ state: "unknown" }); });
    }
    const refresh = () => check();
    refresh();
    const timer = window.setInterval(() => check(true), 60000);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      controller?.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [path, attempt]);
  const id = result?.document_id;
  return <section className="inspector-excerpt">
    {result?.state === "current" && id ? <>
      <h2>{citation.filename}</h2><small>{metadata(citation)}</small>
      <hr />
      {citation.heading_path && !citation.text.trimStart().startsWith(`# ${citation.heading_path}`) && <h3>{citation.heading_path}</h3>}
      {/\.(md|markdown)$/i.test(citation.filename) && citation.text.includes("\n")
        ? <MarkdownExcerpt text={citation.text} />
        : <p>{!citation.text && citation.page_number ? `第 ${citation.page_number} 页图像` : citation.text.length <= 180 ? <mark>{citation.text}</mark> : citation.text}</p>}
      <button className="text-button" onClick={() => push({ kind: "original", id, name: citation.filename,
        page: result.page_number ?? citation.page_number ?? undefined })}>查看原文件<ChevronRight size={14} /></button>
    </> : <div role="status">
      <h3>{!result ? "正在核对原文" : result.state === "changed" ? "原文已变化"
        : result.state === "unavailable" ? "原文不可用" : "无法确认原文状态"}</h3>
      {result && <button className="text-button" onClick={() => retry(n => n + 1)}>重新核对</button>}
    </div>}
    <hr /><button className="text-button" onClick={sources}>本轮全部来源<ChevronRight size={14} /></button>
  </section>;
}

export function useConversationInspector(conversationId: string | null, conversation: Conversation | null, scope: string) {
  const inspector = useWorkspaceInspector();
  const [stack, setStack] = useState<View[]>([]);
  const origin = useRef<Origin | null>(null);
  const anchor = useRef<number | undefined>(undefined);
  const turns = useMemo(() => collectTurns(conversation?.messages ?? []), [conversation?.messages]);
  const view = stack.at(-1);
  const message = view && "messageId" in view ? turns.find(turn => turn.message.id === view.messageId)?.message : undefined;
  const citations = message?.citations ?? [];
  const index = view?.kind === "citation" ? citations.findIndex(item => item.chunk_id === view.chunk) : -1;
  const citation = citations[index];
  const expanded = view?.kind === "cloud" || view?.kind === "original" || view?.kind === "file";
  const mode = expanded ? "preview" : "text";
  useLayoutEffect(() => {
    if (inspector.open && inspector.mode !== mode) inspector.setMode(mode);
    else if (inspector.open && anchor.current !== undefined) {
      alignReading(locate(origin.current), anchor.current);
      anchor.current = undefined;
    }
  }, [inspector, mode]);

  function open(view: View, trigger = document.activeElement) {
    if (trigger instanceof HTMLElement) {
      anchor.current = trigger.getBoundingClientRect().top;
      const key = trigger.dataset.filePreviewTrigger ?? trigger.dataset.citationTrigger;
      origin.current = { element: trigger, selector: key
        ? `[data-file-preview-trigger="${CSS.escape(key)}"],[data-citation-trigger="${CSS.escape(key)}"]` : undefined };
    }
    setStack([view]);
    inspector.setOpen(true);
  }
  function resetInspector() {
    setStack([]);
    inspector.setOpen(false);
    origin.current = null;
    anchor.current = undefined;
  }
  function close() {
    const target = origin.current;
    const top = locate(target)?.getBoundingClientRect().top;
    resetInspector();
    requestAnimationFrame(() => {
      const node = locate(target);
      alignReading(node, top);
      node?.focus({ preventScroll: true });
    });
  }
  function back() {
    if (stack.length > 1) setStack(stack.slice(0, -1));
    else close();
  }
  function push(next: View) { setStack([...stack, next]); }
  function step(delta: number) {
    if (!message || !citations.length) return;
    const chunk = citations[(index + delta + citations.length) % citations.length].chunk_id;
    setStack([...stack.slice(0, -1), { kind: "citation", messageId: message.id, chunk }]);
  }
  useEffect(() => {
    const show = (event: Event) => {
      const detail = (event as CustomEvent<{ id: string; trigger?: HTMLElement }>).detail;
      open({ kind: "cloud", id: detail.id }, detail.trigger);
    };
    window.addEventListener("zhiku:preview", show);
    return () => window.removeEventListener("zhiku:preview", show);
  }, [inspector.setOpen]);
  useEffect(() => {
    if (!inspector.open) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      const layers = document.querySelectorAll('[role="dialog"]:not(:has(#chat-inspector)),[role="menu"],[role="listbox"],:popover-open');
      if ([...layers].some(layer => layer.getClientRects().length)) return;
      event.preventDefault();
      event.stopPropagation();
      back();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [stack, inspector.open]);
  useEffect(() => {
    if (!view || !inspector.target) return;
    inspector.target.querySelector<HTMLElement>("#chat-inspector")?.focus({ preventScroll: true });
  }, [stack.length, view?.kind, inspector.target, inspector.open]);

  const path = `/conversations/${conversationId}/messages/${message?.id}/citations/${citation?.chunk_id}`;
  const panel = inspector.open && view && conversationId === conversation?.id && (
    <WorkspaceInspector>
      <section id="chat-inspector" className="chat-inspector" aria-label={titles[view.kind]} tabIndex={-1}>
        <header>
          {(stack.length > 1 || inspector.compact) && <Tooltip content="返回">
            <button className="icon-button" aria-label="返回" onClick={back}><ArrowLeft size={17} /></button>
          </Tooltip>}
          <strong>{titles[view.kind]}</strong>
          {citation && citations.length > 1 && <>
            <Tooltip content="上一处引用"><button className="icon-button" aria-label="上一处引用" onClick={() => step(-1)}><ChevronLeft size={16} /></button></Tooltip>
            <small aria-live="polite">{index + 1} / {citations.length}</small>
            <Tooltip content="下一处引用"><button className="icon-button" aria-label="下一处引用" onClick={() => step(1)}><ChevronRight size={16} /></button></Tooltip>
          </>}
          {(stack.length > 1 || !inspector.compact) && <Tooltip content="关闭详情">
            <button className="icon-button" aria-label="关闭详情" onClick={close}><X size={17} /></button>
          </Tooltip>}
        </header>
        <div className={expanded ? "inspector-preview" : "inspector-reading"} key={`${stack.length}:${view.kind}:${index}`}>
          {(view.kind === "all" || view.kind === "sources") && turns.map(turn =>
            (view.kind === "all" || view.messageId === turn.message.id) &&
              <Turn key={turn.message.id} turn={turn} all={view.kind === "all"} push={push} />)}
          {view.kind === "citation" && citation && <Excerpt key={path} citation={citation} path={path} push={push}
            sources={() => {
              const previous = stack.findIndex(item => item.kind === "sources" && item.messageId === view.messageId);
              if (previous >= 0) setStack(stack.slice(0, previous + 1));
              else push({ kind: "sources", messageId: view.messageId });
            }} />}
          {view.kind === "trace" && <TraceInspector key={view.trace.id} traceId={view.trace.id}
            knowledgeBaseId={view.trace.knowledge_base_id} knowledgeBaseName={view.trace.knowledge_base_name}
            userFacing onSelectChunk={chunk => {
              if (citations.some(item => item.chunk_id === chunk)) push({ kind: "citation", messageId: view.messageId, chunk });
            }} />}
          {view.kind === "cloud" && <PreviewSurface key={view.id} id={view.id} onClose={back} />}
          {(view.kind === "file" || view.kind === "original") && <FilePreview embedded scope={scope} onClose={back}
            file={{ type: view.kind === "file" ? "resource" : "document", id: view.id, name: view.name }}
            initialPage={view.kind === "original" ? view.page : undefined} />}
        </div>
      </section>
    </WorkspaceInspector>
  );
  return {
    resetInspector, panel, hasDetails: !!turns.length,
    togglePanel: () => inspector.open ? close() : open({ kind: "all" }),
    actions: {
      activeCitation: view?.kind === "citation" && inspector.open ? view : undefined,
      openCitation: (item: Citation, messageId: string) => open({ kind: "citation", messageId, chunk: item.chunk_id }),
      openTrace: (trace: Trace, messageId: string) => open({ kind: "trace", messageId, trace }),
      openSources: (messageId: string) => open({ kind: "sources", messageId }),
      openFile: (id: string, trigger: HTMLElement) => open({ kind: "file", id, name: trigger.textContent?.trim() || "文件" }, trigger),
    },
  };
}
