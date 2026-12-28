import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Copy, Maximize2, Minimize2, X, MessageSquare, Plus } from "lucide-react";
import { request } from "../../lib/http/api";
import { ChatWorkspace, type ReaderChat } from "../chat/chat-workspace";
import { FilePreview } from "../resources/resource-preview";
import type { KnowledgeBase, SourceDocument } from "../workspace/workspace-types";
import { ParsedDocumentView } from "./parsed-document-view";
import type { Passage } from "./passage";

export type Reading = { document: SourceDocument; trigger: string; match?: Passage; ask?: SourceDocument[] };

export function KnowledgeReader({
  entry,
  scope,
  libraries,
  library,
  page,
  close,
}: {
  entry: Reading;
  scope: string;
  libraries: KnowledgeBase[];
  library: KnowledgeBase;
  page: number;
  close: () => void;
}) {
  const sources = entry.ask ?? [entry.document];
  const [doc, setDoc] = useState(entry.document);
  const [previous, setPrevious] = useState<{doc:SourceDocument; match?:Passage; parsed:boolean}>();
  const [match, setMatch] = useState(entry.match);
  const [parsed, setParsed] = useState(!!match && !match.source_locations?.[0]?.block_type.startsWith("visual_"));
  const [downloadTarget, setDownloadTarget] = useState<HTMLDivElement | null>(null);
  const [mounted, setMounted] = useState(!!entry.ask);
  const [open, setOpen] = useState(!!entry.ask);
  const [expanded, setExpanded] = useState(false);
  const [width, setWidth] = useState(420);
  const [selection, setSelection] = useState("");
  const [quote, setQuote] = useState<ReaderChat["quote"]>();
  const [conversation, setConversation] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [added, setAdded] = useState(false);
  useEffect(() => {
    if (!added) return;
    const timer = setTimeout(() => setAdded(false), 2200);
    return () => clearTimeout(timer);
  }, [added,quote]);
  const region = useRef<HTMLDivElement>(null);
  const pending = useRef<AbortController | null>(null);
  const enabled =
    library.status !== "archived" && doc.status === "ready" && doc.is_active && doc.searchable !== false;
  useEffect(() => {
    function select() {
      const sel = window.getSelection();
      setSelection(
        sel && region.current?.contains(sel.anchorNode) && region.current.contains(sel.focusNode)
          ? sel.toString().trim()
          : "",
      );
    }
    document.addEventListener("selectionchange", select);
    return () => {
      pending.current?.abort();
      document.removeEventListener("selectionchange", select);
    };
  }, []);
  function ask(text?: string, focus = true) {
    if (text) setQuote({ text, focus, documentId:doc.id });
    setMounted(true);
    if (focus) {
      setOpen(true);
      setExpanded(false);
    }
    setAdded(!focus);
    window.getSelection()?.removeAllRanges();
    if (focus)
      requestAnimationFrame(() =>
        document.querySelector<HTMLTextAreaElement>(".kb-agent .composer textarea")?.focus(),
      );
  }
  const onCitation: ReaderChat["onCitation"] = async (citation, messageId, fallback) => {
    pending.current?.abort();
    const controller = (pending.current = new AbortController());
    try {
      const resolved = await request<{ state: string; document_id?: string }>(
        `/conversations/${conversation}/messages/${messageId}/citations/${citation.chunk_id}`,
        { signal: controller.signal, cache: "no-store" },
      );
      if (controller.signal.aborted) return;
      const target = sources.find(item=>item.id===resolved.document_id);
      if (
        resolved.state !== "current" ||
        !target ||
        (citation.version_number != null && citation.version_number !== target.version_number)
      )
        return fallback();
      setPrevious({doc,match,parsed});
      setDoc(target);
      setMatch({ ...citation });
      setParsed(!citation.source_locations?.[0]?.block_type.startsWith("visual_"));
      setExpanded(false);
      if (window.matchMedia("(max-width: 900px)").matches) setOpen(false);
    } catch {
      if (!controller.signal.aborted) fallback();
    }
  };
  function resize(n: number) {
    setWidth(Math.min(720, Math.max(350, n)));
  }
  return (
    <div className={`kb-reader${open ? " with-agent" : ""}${expanded ? " expanded" : ""}`}>
      <section className="kb-paper" aria-label="文档阅读">
        <header className="kb-line">
          <button autoFocus aria-label="返回" title="返回" onClick={close}>
            <ArrowLeft size={17} />
          </button>
          {previous&&<button onClick={()=>{
            setDoc(previous.doc);setMatch(previous.match);setParsed(previous.parsed);setPrevious(undefined);
          }}>返回上一处</button>}
          {sources.length>1?<select aria-label="切换阅读文档" value={doc.id} onChange={e=>{
            pending.current?.abort();
            setDoc(sources.find(item=>item.id===e.target.value)!);
            setMatch(undefined);setPrevious(undefined);
          }}>{sources.map(item=><option key={item.id} value={item.id}>{item.filename}</option>)}</select>:<strong title={doc.filename}>{doc.filename}</strong>}
          <button aria-pressed={!parsed} onClick={() => setParsed(false)}>
            原文件
          </button>
          <button aria-pressed={parsed} onClick={() => setParsed(true)}>
            解析文本
          </button>
          <div className="kb-download" ref={setDownloadTarget} hidden={parsed} />
          {enabled && !open && (
            <button onClick={() => ask()}>
              <MessageSquare size={15} />
              Agent
            </button>
          )}
        </header>
        <div className="kb-pages" ref={region} key={doc.id}>
          <div hidden={parsed} className="kb-page">
            <FilePreview
              embedded
              downloadTarget={downloadTarget}
              scope={scope}
              onClose={close}
              file={{ type: "document", id: doc.id, name: doc.filename }}
              initialPage={match?.page_number ?? (doc.id===entry.document.id?page:1)}
            />
          </div>
          <div hidden={!parsed} className="kb-page" role="tabpanel" tabIndex={-1}>
            <ParsedDocumentView
              id={doc.id}
              active={parsed}
              match={match}
            />
          </div>
        </div>
        {added&&!selection&&<div className="kb-quote" role="status">已加入对话</div>}
        {selection && (
          <div className="kb-quote kb-line" onMouseDown={(e) => e.preventDefault()}>
            {enabled && (
              <>
                <button onClick={() => ask(selection)}>
                  <MessageSquare size={14} />
                  询问 Agent
                </button>
                <button onClick={() => ask(selection, false)}>
                  <Plus size={14} />
                  加入对话
                </button>
              </>
            )}
            <button
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(selection);
                  window.getSelection()?.removeAllRanges();
                  setError("");
                } catch {
                  setError("复制失败，请手动复制");
                }
              }}
            >
              <Copy size={14} />
              复制
            </button>
            {error && <small role="alert">{error}</small>}
          </div>
        )}
      </section>
      {open && !expanded && (
        <div
          className="kb-resize"
          role="separator"
          tabIndex={0}
          aria-label="调整对话宽度"
          aria-orientation="vertical"
          aria-valuemin={350}
          aria-valuemax={720}
          aria-valuenow={width}
          onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
          onPointerMove={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId))
              resize(e.currentTarget.parentElement!.getBoundingClientRect().right - e.clientX);
          }}
          onKeyDown={(e) => {
            if (["ArrowLeft", "ArrowRight"].includes(e.key)) resize(width + (e.key === "ArrowLeft" ? 24 : -24));
          }}
        />
      )}
      {mounted && enabled && (
        <aside className="kb-agent" hidden={!open} style={{ width }}>
          <header className="kb-line">
            <strong>Agent</strong>
            <button aria-label={expanded ? "并排阅读" : "展开对话"} onClick={() => setExpanded(!expanded)}>
              {expanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
            </button>
            <button
              aria-label="返回阅读"
              onClick={() => {
                setExpanded(false);
                setOpen(false);
              }}
            >
              <X size={16} />
            </button>
          </header>
          <ChatWorkspace
            libraries={libraries}
            libraryId={null}
            conversationId={conversation}
            libraryLoading={false}
            libraryError={false}
            reader={{
              documents: sources.map(({ id, filename, knowledge_base_id }) => ({
                id,
                filename,
                knowledge_base_id,
                knowledge_base_name: library.name,
              })),
              quote,
              onCreated: setConversation,
              onCitation,
            }}
          />
        </aside>
      )}
    </div>
  );
}
