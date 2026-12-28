"use client";

import { FormEvent, useEffect, useRef, useState } from "react";
import {
  Files,
  ChevronDown,
  ArrowUpRight,
  ChevronRight,
  CircleAlert,
  Copy,
  FileText,
  Loader2,
  Search,
  X,
} from "lucide-react";
import { request } from "../../../lib/http/api";
import type { SourceDocument } from "../../workspace/workspace-types";
import "./retrieval.css";

type TraceResult = {
  chunk_id: string;
  filename: string;
  rank: number;
  score: number;
  lexical_rank: number | null;
  vector_rank: number | null;
  vector_distance: number | null;
  fused_score?: number | null;
  fused_rank?: number | null;
  rerank_score?: number | null;
};
type QueryTrace = {
  id: string;
  knowledge_base_id: string;
  query: string;
  retrieval_mode: string;
  search_models?: { rerank?: { status: string } | null; embedding?: { status: string }[] };
  embedding_provider: string | null;
  embedding_model: string | null;
  embedding_dimension: number | null;
  result_count: number;
  results: TraceResult[];
  created_at: string;
};
type RetrievedChunk = {
  id: string;
  document_id: string;
  ordinal: number;
  version_number?: number | null;
  text: string;
  token_count: number;
  char_start: number;
  char_end: number;
  heading_path: string | null;
  page_number?: number | null;
  source_locations?: { block_type: string }[];
};
type Retrieval = {
  trace: QueryTrace;
  results: {
    trace_id: string;
    chunk: RetrievedChunk;
    score: number;
    filename: string;
  }[];
};
export const RETRIEVAL_MODES: Record<string, string> = {
  bm25: "关键词检索",
  bm25_fallback: "关键词回退",
  hybrid: "混合检索",
  lexical: "关键词检索",
  lexical_fallback: "关键词回退",
  no_evidence: "无足够证据",
};
const MODES = RETRIEVAL_MODES;

function RankMetrics({ result }: { result: TraceResult }) {
  return (
    <dl className="rank-metrics">
      <div>
        <dt>{result.fused_score == null ? "检索分数" : "融合分数"}</dt>
        <dd>{(result.fused_score ?? result.score).toFixed(5)}</dd>
      </div>
      <div>
        <dt>关键词排名</dt>
        <dd>{result.lexical_rank ?? "—"}</dd>
      </div>
      {result.fused_rank != null && (
        <div>
          <dt>融合排名</dt>
          <dd>{result.fused_rank}</dd>
        </div>
      )}
      {result.rerank_score != null && (
        <>
          <div>
            <dt>重排后排名</dt>
            <dd>{result.rank}</dd>
          </div>
          <div>
            <dt>重排分数</dt>
            <dd>{result.rerank_score.toFixed(5)}</dd>
          </div>
        </>
      )}
      <div>
        <dt>向量排名</dt>
        <dd>{result.vector_rank ?? "—"}</dd>
      </div>
      <div>
        <dt>向量距离</dt>
        <dd>{result.vector_distance?.toFixed(4) ?? "—"}</dd>
      </div>
    </dl>
  );
}

function TraceSummary({ trace }: { trace: QueryTrace }) {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);
  return (
    <>
      <dl className="trace-metadata">
        <div>
          <dt>检索模式</dt>
          <dd>{MODES[trace.retrieval_mode] ?? trace.retrieval_mode}</dd>
        </div>
        <div>
          <dt>向量模型</dt>
          <dd>{trace.retrieval_mode === "bm25" ? "未使用" : trace.embedding_model || "未配置"}</dd>
        </div>
        <div>
          <dt>向量维度</dt>
          <dd>{trace.embedding_dimension ?? "—"}</dd>
        </div>
        <div>
          <dt>检索时间</dt>
          <dd>{new Date(trace.created_at).toLocaleString("zh-CN")}</dd>
        </div>
      </dl>
      <div className="trace-identity">
        <span>TRACE</span>
        <code>{trace.id}</code>
        <button
          className="icon-button"
          title={copied ? "已复制" : "复制 Trace ID"}
          aria-label="复制 Trace ID"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(trace.id);
              setCopied(true);
              setCopyError(false);
            } catch {
              setCopyError(true);
            }
          }}
        >
          <Copy size={14} />
        </button>
        {copied && <span role="status">已复制</span>}
      </div>
      {copyError && (
        <p className="retrieval-error" role="alert">
          浏览器不允许访问剪贴板
        </p>
      )}
      {["lexical_fallback", "bm25_fallback"].includes(trace.retrieval_mode) && (
        <p className="retrieval-warning">
          <CircleAlert size={15} />
          本次仅返回关键词检索结果。
        </p>
      )}
    </>
  );
}

export function TraceInspector({
  traceId,
  knowledgeBaseId,
  knowledgeBaseName,
  userFacing = false,
  onSelectChunk,
}: {
  traceId: string;
  knowledgeBaseId: string;
  knowledgeBaseName?: string;
  userFacing?: boolean;
  onSelectChunk?: (chunkId: string) => void;
}) {
  const [trace, setTrace] = useState<QueryTrace | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setTrace(null);
    setError("");
    request<QueryTrace>(`/traces/${traceId}`, { signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return;
        if (data.knowledge_base_id !== knowledgeBaseId) throw new Error("检索记录不属于当前知识库");
        setTrace(data);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "检索记录加载失败");
      });
    return () => controller.abort();
  }, [traceId, knowledgeBaseId, attempt]);
  return (
    <div className={`trace-inspector${userFacing ? " trace-inspector-user" : ""}`}>
      {error ? (
        <div className="retrieval-error" role="alert">
          {error}
          <button className="secondary" onClick={() => setAttempt((value) => value + 1)}>
            重试
          </button>
        </div>
      ) : !trace ? (
        <div className="thinking" role="status">
          <Loader2 size={17} className="spin" />
          正在加载检索记录…
        </div>
      ) : userFacing ? (
        <>
          <div className="trace-user-query-card">
            <span className="trace-user-query-label">检索词</span>
            <p className="trace-query">{trace.query}</p>
            <div className="trace-user-meta">
              {knowledgeBaseName && <span>{knowledgeBaseName}</span>}
              <span>{MODES[trace.retrieval_mode] ?? trace.retrieval_mode}</span>
              <span>召回 {trace.result_count} 条</span>
            </div>
          </div>
          {["lexical_fallback", "bm25_fallback"].includes(trace.retrieval_mode) && (
            <p className="retrieval-warning">
              <CircleAlert size={15} />
              本次仅返回关键词检索结果。
            </p>
          )}
          <h3 className="trace-results-heading">
            召回结果<span>{trace.result_count}</span>
          </h3>
          {trace.results.length ? (
            <div className="trace-user-results">
              {trace.results.map((result) => {
                const channels = [
                  result.vector_rank != null ? `语义匹配 #${result.vector_rank}` : "",
                  result.lexical_rank != null ? `关键词 #${result.lexical_rank}` : "",
                ].filter(Boolean);
                const interactive = !!onSelectChunk;
                return interactive ? (
                  <button
                    type="button"
                    className="trace-user-result trace-user-result-button"
                    key={result.chunk_id}
                    onClick={() => onSelectChunk(result.chunk_id)}
                  >
                    <span className="retrieval-rank">{result.rank}</span>
                    <span className="trace-user-result-copy">
                      <strong title={result.filename}>{result.filename}</strong>
                      <small>{channels.length ? channels.join(" · ") : "相关片段"}</small>
                    </span>
                    <ChevronRight size={14} className="chat-inspector-item-arrow" aria-hidden="true" />
                  </button>
                ) : (
                  <div className="trace-user-result" key={result.chunk_id}>
                    <span className="retrieval-rank">{result.rank}</span>
                    <span className="trace-user-result-copy">
                      <strong title={result.filename}>{result.filename}</strong>
                      <small>{channels.length ? channels.join(" · ") : "相关片段"}</small>
                    </span>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="retrieval-muted">本次检索没有召回片段</p>
          )}
        </>
      ) : (
        <>
          <p className="trace-query">{trace.query}</p>
          <TraceSummary trace={trace} />
          <h3 className="trace-results-heading">
            召回结果<span>{trace.result_count}</span>
          </h3>
          {trace.results.map((result) => (
            <div className="trace-result" key={result.chunk_id}>
              <div className="trace-result-name">
                <span className="retrieval-rank">{result.rank}</span>
                <FileText size={16} />
                <strong>{result.filename}</strong>
              </div>
              <RankMetrics result={result} />
              <code className="chunk-id">{result.chunk_id}</code>
            </div>
          ))}
          {!trace.results.length && <p className="retrieval-muted">本次检索没有召回片段</p>}
        </>
      )}
    </div>
  );
}

export function RetrievalPanel({
  knowledgeBaseId,
  documents,
  onPreview,
}: {
  knowledgeBaseId: string;
  documents: SourceDocument[];
  onPreview: (doc: SourceDocument, chunk: RetrievedChunk, trigger: string) => void;
}) {
  const [ids, setIds] = useState<string[]>([]);
  const [filter, setFilter] = useState("");
  const [panel, setPanel] = useState<number | null>(null);
  const origin = useRef<HTMLButtonElement | null>(null);
  const scope = useRef<HTMLDetailsElement>(null);
  const ready = documents.filter((d) => d.status === "ready" && d.is_active && d.searchable !== false);
  const stale = ids.some((id) => !ready.some((d) => d.id === id));
  function close() {
    setPanel(null);
    origin.current?.focus({ preventScroll: true });
  }
  function open(i: number, el: HTMLButtonElement) {
    origin.current = el;
    setPanel(i);
    requestAnimationFrame(() =>
      document.querySelector<HTMLButtonElement>(".kb-detail button")?.focus({ preventScroll: true }),
    );
  }
  function reset() {
    setPanel(null);
    setError("");
    setRetrieval(null);
  }
  useEffect(() => {
    function outside(e: Event) {
      if (scope.current && !scope.current.contains(e.target as Node)) scope.current.open = false;
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, []);
  const [query, setQuery] = useState("");
  const [retrieval, setRetrieval] = useState<Retrieval | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  async function search(event: FormEvent) {
    event.preventDefault();
    if (loading) {
      pending.current?.abort();
      setLoading(false);
      return;
    }
    if (!query.trim() || stale || !ready.length) return;
    setPanel(null);
    if (scope.current) scope.current.open = false;
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setError("");
    setRetrieval(null);
    try {
      const data = await request<Retrieval>(`/knowledge-bases/${knowledgeBaseId}/retrieval`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: query.trim(), ...(ids.length ? { document_ids: ids } : {}) }),
        signal: controller.signal,
      });
      if (!controller.signal.aborted) setRetrieval(data);
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "检索失败，请重试");
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }
  const results =
    retrieval?.results.filter((r) =>
      ready.some(
        (d) =>
          d.id === r.chunk.document_id && (!r.chunk.version_number || r.chunk.version_number === d.version_number),
      ),
    ) ?? [];
  const item = results.find((r) => r.chunk.ordinal >= 0 && retrieval?.results.indexOf(r) === panel);
  const rankFor = (result: Retrieval["results"][number]) =>
    retrieval?.trace.results.find((r) => r.chunk_id === result.chunk.id);
  function original(r: Retrieval["results"][number], id: string) {
    const doc = ready.find((d) => d.id === r.chunk.document_id);
    if (doc) onPreview(doc, r.chunk, "#" + id);
  }
  const location = (r: Retrieval["results"][number]) =>
    [
      r.chunk.heading_path,
      r.chunk.page_number && `第 ${r.chunk.page_number} 页`,
      r.chunk.version_number && `v${r.chunk.version_number}`,
      ({ visual_page: "原页", visual_crop: "局部图", visual_image: "图片" } as Record<string, string>)[r.chunk.source_locations?.[0]?.block_type ?? ""] ?? `片段 ${r.chunk.ordinal + 1}`,
    ]
      .filter(Boolean)
      .join(" · ");
  return (
    <section
      className="kb-test"
      aria-label="检索测试"
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        if (scope.current?.open) {
          scope.current.open = false;
          scope.current.querySelector("summary")?.focus();
        } else if (panel !== null) close();
      }}
    >
      <div className="kb-results">
        <form onSubmit={search}>
          <label>
            <Search size={17} />
            <input
              aria-label="检索问题"
              placeholder="输入问题或关键词"
              maxLength={4000}
              value={query}
              disabled={loading}
              onChange={(e) => {
                reset();
                setQuery(e.target.value);
              }}
            />
          </label>
          <div className="kb-line">
            <details ref={scope}>
              <summary>
                <Files size={15} />
                {ids.length ? `已选 ${ids.length} 份文档` : "全部文档"}
                <ChevronDown size={14} />
              </summary>
              <div className="kb-scope">
                <input
                  type="search"
                  value={filter}
                  aria-label="搜索可检索文档"
                  placeholder="搜索文档"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") e.preventDefault();
                  }}
                  onChange={(e) => setFilter(e.target.value)}
                />
                <div className="kb-line">
                  <button
                    type="button"
                    disabled={loading}
                    onClick={() => {
                      setIds([]);
                      reset();
                      setFilter("");
                    }}
                  >
                    全部文档
                  </button>
                  <small>已选 {ids.length} / 8</small>
                </div>
                {ready
                  .filter((d) => d.filename.toLowerCase().includes(filter.trim().toLowerCase()))
                  .map((d) => (
                    <label key={d.id}>
                      <input
                        type="checkbox"
                        disabled={loading || (!ids.includes(d.id) && ids.length >= 8)}
                        checked={ids.includes(d.id)}
                        onChange={(e) => {
                          setIds(e.target.checked ? [...ids, d.id] : ids.filter((id) => id !== d.id));
                          reset();
                        }}
                      />
                      {d.filename}
                    </label>
                  ))}
              </div>
            </details>
            <button
              type="submit"
              className="primary"
              disabled={!loading && (!query.trim() || stale || !ready.length)}
            >
              {loading ? "取消" : error ? "重试" : "检索"}
              <ArrowUpRight size={15} />
            </button>
          </div>
        </form>
        {stale ? (
          <p role="alert">所选文档状态已变化，请重新选择范围。</p>
        ) : (
          documents.length > ready.length && (
            <p className="kb-muted">{documents.length - ready.length} 份文档未就绪，暂不参与检索</p>
          )
        )}
        {error && <p role="alert">{error}</p>}
        {loading && <p role="status">正在检索…</p>}
        {!retrieval && !loading && !error && (
          <p className="kb-empty">{ready.length ? "输入问题，查看知识库中的相关片段" : "暂无可检索的文档"}</p>
        )}
        {retrieval && (
          <>
            <div className="kb-line kb-summary">
              <b>{results.length} 个片段</b>
              <small>来自 {new Set(results.map((r) => r.chunk.document_id)).size} 份文档</small>
              <button onClick={(e) => open(-1, e.currentTarget)}>
                检索记录
                <ChevronRight size={14} />
              </button>
            </div>
            {retrieval.trace.search_models?.rerank?.status === "unavailable" && <p>本次未能重排，已保留检索顺序。</p>}
            {retrieval.trace.retrieval_mode === "hybrid" && retrieval.trace.search_models?.embedding?.some(e => ["incompatible", "unavailable"].includes(e.status)) && <p>部分文档仅按关键词检索。</p>}
            {retrieval.trace.retrieval_mode.endsWith("_fallback") && <p>本次仅使用关键词检索。</p>}
            {!results.length && (
              <p className="kb-empty">没有匹配的片段，试试其他关键词{ids.length ? "或扩大检索范围" : ""}。</p>
            )}
            {results.map((r) => {
              const rank = rankFor(r),
                i = retrieval.results.indexOf(r),
                id = "kb-source-" + r.chunk.id;
              return (
                <article key={r.chunk.id} className={i === panel ? "current" : ""}>
                  <button className="kb-hit" onClick={(e) => open(i, e.currentTarget)}>
                    <small>{rank?.rank ?? i + 1}</small>
                    <span>
                      <b>
                        <FileText size={15} />
                        {r.filename}
                      </b>
                      <small>{location(r)}</small>
                      <span>{r.chunk.text || "查看原图"}</span>
                    </span>
                  </button>
                  <div className="kb-line">
                    <small>
                      {[rank?.lexical_rank && "关键词命中", rank?.vector_rank && "语义命中"]
                        .filter(Boolean)
                        .join(" · ")}
                    </small>
                    <button id={id} onClick={() => original(r, id)}>
                      查看原文
                      <ArrowUpRight size={14} />
                    </button>
                  </div>
                </article>
              );
            })}
          </>
        )}
      </div>
      {retrieval && (panel === -1 || item) && (
        <aside className="kb-detail">
          <div className="kb-line">
            <b>{item ? "片段详情" : "检索记录"}</b>
            <button aria-label="关闭详情" onClick={close}>
              <X size={16} />
            </button>
          </div>
          {item ? (
            <>
              <h3>{item.filename}</h3>
              <small>{location(item)}</small>
              <p>{item.chunk.text || "查看原图"}</p>
              <button id="kb-read" onClick={() => original(item, "kb-read")}>
                查看完整原文
                <ArrowUpRight size={15} />
              </button>
              {rankFor(item) && (
                <>
                  <h3>排名分析</h3>
                  <RankMetrics result={rankFor(item)!} />
                </>
              )}
            </>
          ) : (
            <TraceSummary trace={retrieval.trace} />
          )}
        </aside>
      )}
    </section>
  );
}
