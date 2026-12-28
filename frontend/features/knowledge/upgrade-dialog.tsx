import { useEffect, useState } from "react";
import { Modal } from "../../components/ui/modal";
import { request } from "../../lib/http/api";
import type { KnowledgeBase, SourceDocument } from "../workspace/workspace-types";

export type UpgradeTarget = { library: KnowledgeBase; documents?: SourceDocument[] };
type Quote = {
  count: number; skipped: number; unavailable: number; changes_default: boolean;
  confirmation: string; estimated_credits: string;
};

function submit({ library, documents }: UpgradeTarget, confirmation?: string, signal?: AbortSignal) {
  return request<Quote>(`/knowledge-bases/${library.id}/upgrade`, {
    method: "POST", signal, headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ scope: documents ? "documents" : "library",
      document_ids: documents?.map(doc => doc.id), confirmation }),
  });
}

export function UpgradeDialog({ target, close, complete }: {
  target: UpgradeTarget; close: () => void; complete: (count: number) => void;
}) {
  const [quote, setQuote] = useState<Quote>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    submit(target, undefined, controller.signal).then(result => {
      if (!controller.signal.aborted) setQuote(result);
    }).catch(e => {
      if (!controller.signal.aborted) setError(e.message || "费用预估失败，请稍后重试");
    });
    return () => controller.abort();
  }, [target, attempt]);
  async function confirm() {
    if (!quote || busy) return;
    setBusy(true);
    try {
      const result = await submit(target, quote.confirmation);
      if (result.count || result.changes_default) complete(result.count);
      else {
        setQuote(result);
        setBusy(false);
      }
    } catch (e) {
      setQuote(undefined);
      setError(e instanceof Error ? e.message : "升级未提交，请重试");
      setBusy(false);
    }
  }
  const docs = target.documents;
  const scope = !docs ? "整库" : docs.length === 1 ? "此文档" : "所选文档";
  const defaultMode = target.library.search_mode === "smart" ? "高级模式" : "经济模式";
  const onlyDefault = quote?.changes_default && !quote.count;
  const actionable = quote && (quote.count > 0 || quote.changes_default);
  return <Modal title={onlyDefault ? "更改新文档的检索模式" : !docs ? "整库升级为高级模式" : `升级${scope}为高级模式`}
    onClose={close} busy={busy} initialFocusSelector=".secondary">
    <div className="modal-form kb-upgrade">
      <strong>{!docs ? target.library.name : docs.length === 1 ? docs[0].filename : `已选 ${docs.length} 份文档`}</strong>
      {quote ? <>
        <dl>
          <div><dt>本次升级</dt><dd>{quote.count ? `${quote.count} 份文档` : "无可升级文档"}
            {quote.skipped > 0 && `，跳过 ${quote.skipped} 份`}</dd></div>
          <div><dt>后续上传</dt><dd>{quote.changes_default ? "改为高级模式" : `仍用${defaultMode}`}</dd></div>
          {quote.count > 0 && <div><dt>本次索引预估费用</dt><dd className="kb-cost">{quote.estimated_credits} 积分</dd></div>}
        </dl>
        {quote.unavailable > 0 && <p>跳过的文档中有 {quote.unavailable} 份需先完成解析。</p>}
        {actionable && <>
          <p>{quote.count > 0 && "预估仅含本次索引。"}图文索引、重排和看图问答按实际用量计费。</p>
          <p className="kb-irreversible">升级后不能降级。</p>
        </>}
      </> : !error && <p role="status">正在预估费用…</p>}
      {error && <p role="alert" className="form-error">{error}</p>}
      <div className="modal-footer">
        <button className="secondary" disabled={busy} onClick={close}>取消</button>
        {error ? <button className="primary" onClick={() => {
          setError("");
          setAttempt(value => value + 1);
        }}>重新预估</button> : actionable && <button className="primary" disabled={busy} onClick={confirm}>
          {busy ? "正在提交…" : onlyDefault ? "仅更改新文档模式" : !docs ? "确认整库升级" : `确认升级${scope}`}
        </button>}
      </div>
    </div>
  </Modal>;
}
