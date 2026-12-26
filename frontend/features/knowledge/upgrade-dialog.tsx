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
  useEffect(() => {
    const controller = new AbortController();
    submit(target, undefined, controller.signal).then(setQuote).catch(e => {
      if (!controller.signal.aborted) setError(e.message || "费用预估失败，请稍后重试");
    });
    return () => controller.abort();
  }, [target]);
  async function confirm() {
    if (!quote || busy) return;
    setBusy(true);
    try {
      const result = await submit(target, quote.confirmation);
      complete(result.count);
    } catch (e) {
      setError(e instanceof Error ? e.message : "升级未提交，请重试");
      setBusy(false);
    }
  }
  const docs = target.documents;
  return <Modal title="升级为智能模式" onClose={close} busy={busy} initialFocusSelector=".secondary">
    <div className="modal-form">
      <p className="confirm-target">{!docs ? `整个知识库「${target.library.name}」` : docs.length === 1 ? docs[0].filename : `已选 ${docs.length} 份文档`}</p>
      {quote ? <>
        <p>本次升级 {quote.count} 份，预计消耗 <strong>{quote.estimated_credits} 积分</strong>。</p>
        {quote.skipped > 0 && <p>跳过 {quote.skipped} 份已升级、升级中或未解析成功的文档。</p>}
        <p className="confirm-copy">{quote.changes_default ? "后续上传也使用智能模式。" : "新文档的默认模式不变。"}向量化和检索时的模型重排按实际用量计费。升级后不能降级。</p>
      </> : !error && <p role="status">正在预估费用…</p>}
      {error && <p role="alert" className="form-error">{error}</p>}
      <div className="modal-footer">
        <button className="secondary" disabled={busy} onClick={close}>取消</button>
        <button className="primary" disabled={busy || !!error || (!quote?.count && !quote?.changes_default)} onClick={confirm}>
          {busy ? "正在提交…" : "确认升级"}
        </button>
      </div>
    </div>
  </Modal>;
}
