import { useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { request } from "../../lib/http/api";
import type { KnowledgeBase, SourceDocument } from "../workspace/workspace-types";

const labels = { name: "名称", description: "描述", tags: "标签" };
type Field = keyof typeof labels;
export function LibrarySettings({
  selected,
  busy,
  canEdit,
  documents,
  unavailable,
  refresh,
  restore,
  archive,
  upgrade,
}: {
  selected: KnowledgeBase;
  busy: boolean;
  canEdit: boolean;
  documents: SourceDocument[];
  unavailable: boolean;
  refresh: () => Promise<unknown>;
  restore: () => void;
  archive: () => void;
  upgrade: () => void;
}) {
  const [edit, setEdit] = useState<Field>();
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const archived = selected.status === "archived";
  const current = documents.filter((doc) => doc.is_active);
  const smart = current.filter((doc) => doc.search_mode === "smart").length;
  const upgrading = current.filter((doc) => doc.search_mode === "economy" && doc.status === "ready"
    && (doc.job?.state === "queued" || doc.job?.state === "running")).length;
  const failed = current.filter((doc) => doc.status === "failed").length;
  const pending = current.filter((doc) => doc.status === "queued" || doc.status === "processing").length;
  const status = [upgrading && `${upgrading} 份升级中`, pending && `${pending} 份处理中`,
    failed && `${failed} 份处理失败`].filter(Boolean).join(" · ");
  async function save() {
    if (!edit || saving) return;
    const tags = text
      .split(/[,，]/)
      .map((t) => t.trim())
      .filter(Boolean);
    if (edit === "tags" && (tags.length > 12 || tags.some((t) => t.length > 40)))
      return setError("最多 12 个标签，每个不超过 40 字");
    setSaving(true);
    setError("");
    try {
      await request(`/knowledge-bases/${selected.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: edit === "name" ? text.trim() : selected.name,
          description: edit === "description" ? text.trim() || null : selected.description,
          tags: edit === "tags" ? tags : selected.tags,
        }),
      });
      await refresh();
      setEdit(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存失败，请重试");
    } finally {
      setSaving(false);
    }
  }
  return (
    <section className="kb-config" aria-label="知识库设置">
      <h2>检索模式</h2>
      <div className="kb-field kb-search-setting">
        <span>新上传的文档</span>
        <div><strong>{selected.search_mode === "smart" ? "高级模式" : "经济模式"}</strong>
          <p>{selected.search_mode === "smart" ? "支持关键词、语义和图像检索。" : "按关键词检索，之后可单独升级。"}</p>
        </div>
      </div>
      <div className="kb-field kb-search-setting">
        <span>已有文档</span>
        <div aria-live="polite">
          {unavailable ? "暂无法统计" : !current.length ? "暂无文档" : <>
            <div className="kb-mode-counts">
              <span>经济模式 {current.length - smart - upgrading} 份</span>
              <span>高级模式 {smart} 份</span>
            </div>
            {status && <p>{status}</p>}
          </>}
        </div>
        <a href={`/knowledge/${selected.id}/documents`}>查看文档 <ArrowUpRight size={14} /></a>
      </div>
      {canEdit && !archived && selected.search_mode === "economy" && (
        <div className="kb-field kb-search-setting">
          <span>整库升级</span>
          <div>将可升级的文档和后续上传的文档改为高级模式。<p>升级后不能降级。</p></div>
          <button className="secondary" disabled={busy || unavailable} onClick={upgrade}>查看升级费用</button>
        </div>
      )}
      <h2>基本信息</h2>
      {(Object.keys(labels) as Field[]).map((k) => (
        <div key={k} className="kb-field">
          <span>{labels[k]}</span>
          {edit === k ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void save();
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape" && !saving && !e.nativeEvent.isComposing) setEdit(undefined);
              }}
            >
              {k === "description" ? (
                <textarea
                  autoFocus
                  aria-label={labels[k]}
                  rows={3}
                  maxLength={2000}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                />
              ) : (
                <input
                  autoFocus
                  aria-label={labels[k]}
                  maxLength={k === "name" ? 200 : 500}
                  value={text}
                  placeholder={k === "tags" ? "用逗号分隔标签" : ""}
                  onChange={(e) => setText(e.target.value)}
                />
              )}
              {error && <p role="alert">{error}</p>}
              <footer>
                <button type="button" disabled={saving} onClick={() => setEdit(undefined)}>
                  取消
                </button>
                <button className="primary" disabled={saving || (k === "name" && !text.trim())}>
                  保存
                </button>
              </footer>
            </form>
          ) : (
            <>
              <div>
                {k === "tags"
                  ? selected.tags.length
                    ? selected.tags.map((t) => (
                        <span key={t} className="kb-tag">
                          {t}
                        </span>
                      ))
                    : "暂无标签"
                  : selected[k] || "暂无描述"}
              </div>
              {canEdit && (
                <button
                  disabled={!!edit || busy}
                  aria-label={"编辑" + labels[k]}
                  onClick={() => {
                    setError("");
                    setText(k === "tags" ? selected.tags.join("，") : selected[k] || "");
                    setEdit(k);
                  }}
                >
                  编辑
                </button>
              )}
            </>
          )}
        </div>
      ))}
      {canEdit && (
        <>
          <h2>知识库管理</h2>
          <div className="kb-manage">
            <div>
              {archived ? "恢复" : "归档"}知识库
              <p>
                {archived
                  ? "恢复后可以继续上传、检索和提问。"
                  : "归档后暂停上传、检索和新问答。文档保留，可随时恢复。"}
              </p>
            </div>
            <button
              disabled={busy || !!edit}
              className={archived ? "" : "kb-danger"}
              onClick={archived ? restore : archive}
            >
              {archived ? "恢复" : "归档"}
            </button>
          </div>
        </>
      )}
    </section>
  );
}
