import { FileText } from "lucide-react";
import { DocumentRowMenu } from "./document-row-menu";
import { DocumentTableSkeleton } from "./document-table-skeleton";
import { extension, formatDate } from "./document-metadata";
import { bytes as formatBytes } from "../resources/storage-types";
import { documentIssue, documentRetryLabel, type SourceDocument } from "../workspace/workspace-types";

const STATUS: Record<string, string> = {
  ready: "已就绪",
  queued: "排队中",
  processing: "处理中",
  failed: "处理失败",
  deleted: "已删除",
};

export function DocumentTable({
  loading,
  visibleDocuments,
  trash,
  busy,
  canEdit,
  checked,
  setChecked,
  showDocument,
  updateDocument,
  updateJob,
  openReplacement,
  upgrade,
}: {
  upgrade: (doc: SourceDocument) => void;
  loading: boolean;
  checked: string[];
  setChecked: (ids: string[]) => void;
  visibleDocuments: SourceDocument[];
  trash: boolean;
  busy: boolean;
  canEdit: boolean;
  showDocument: (doc: SourceDocument, trigger?: string) => void;
  updateDocument: (doc: SourceDocument, action: "restore" | "delete") => void;
  updateJob: (doc: SourceDocument, action: "retry" | "cancel") => void;
  openReplacement: (doc: SourceDocument) => void;
}) {
  return (
    <table>
      <thead>
        <tr>
          <th>
            <div className="kb-name">
              {canEdit && (
                <input
                  type="checkbox"
                  aria-label="全选当前文档"
                  disabled={busy || loading || !visibleDocuments.length}
                  ref={(el) => {
                    if (el) el.indeterminate = checked.length > 0 && checked.length < visibleDocuments.length;
                  }}
                  checked={!!visibleDocuments.length && checked.length === visibleDocuments.length}
                  onChange={(e) => setChecked(e.target.checked ? visibleDocuments.map((d) => d.id) : [])}
                />
              )}
              文档名称
            </div>
          </th>
          <th>状态</th>
          <th className="date-column">更新时间</th>
          <th className="actions-column">
            <span className="sr-only">操作</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {loading ? (
          <DocumentTableSkeleton rows={4} />
        ) : (
          visibleDocuments.map((doc) => {
            const issue = documentIssue(doc);
            const upgrading = doc.search_mode === "economy" && doc.status === "ready";
            const mode = doc.search_mode === "smart" ? "智能" : "经济";
            const progress = !upgrading ? "" : doc.job?.state === "failed" ? " · 升级失败"
              : doc.job?.state === "queued" ? " · 等待升级" : doc.job?.state === "running" ? " · 升级中" : "";
            return (
              <tr key={doc.id} data-document-row={doc.id}>
                <td>
                  <div className="kb-name">
                    {canEdit && (
                      <input
                        type="checkbox"
                        aria-label={`选择 ${doc.filename}`}
                        disabled={busy}
                        checked={checked.includes(doc.id)}
                        onChange={(e) =>
                          setChecked(
                            e.target.checked ? [...checked, doc.id] : checked.filter((id) => id !== doc.id),
                          )
                        }
                      />
                    )}
                    <button
                      className="document-name"
                      data-document-preview={doc.id}
                      onClick={() => showDocument(doc)}
                      title={doc.filename}
                    >
                      <span className={`file-symbol file-${extension(doc.filename).toLowerCase()}`}>
                        <FileText size={20} strokeWidth={1.5} />
                      </span>
                      <span className="filename">
                        <strong>{doc.filename}</strong>
                        <small>
                          {mode}{progress} · {extension(doc.filename)} · {formatBytes(doc.size_bytes)}
                        </small>
                      </span>
                    </button>
                  </div>
                </td>
                <td>
                  <span className={`document-status ${doc.status}`} title={issue}>
                    <span className="status-dot" />
                    {documentRetryLabel(
                      doc.status,
                      doc.job?.state,
                      doc.job?.retry_after,
                      doc.job?.retry_progress,
                    ) ||
                      STATUS[doc.status] ||
                      doc.status}
                  </span>
                  {issue && <small className="document-error">{issue}</small>}
                </td>
                <td className="date-column metadata">{formatDate(doc.updated_at ?? doc.created_at)}</td>
                <td>
                  <DocumentRowMenu
                    doc={doc}
                    trash={trash}
                    busy={busy}
                    canEdit={canEdit}
                    onPreview={() => showDocument(doc, `[id="document-actions-${doc.id}"]`)}
                    onDelete={() => updateDocument(doc, trash ? "restore" : "delete")}
                    onRetry={() => updateJob(doc, "retry")}
                    onCancel={() => updateJob(doc, "cancel")}
                    onUpgrade={() => upgrade(doc)}
                    onReplace={() => openReplacement(doc)}
                  />
                </td>
              </tr>
            );
          })
        )}
      </tbody>
    </table>
  );
}
