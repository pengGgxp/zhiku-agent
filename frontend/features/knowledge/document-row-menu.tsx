"use client";

import { useState, type ReactNode } from "react";
import { BookOpen, MoreHorizontal, RotateCcw, Trash2, Upload, XCircle } from "lucide-react";
import { Tooltip } from "../../components/ui/tooltip";
import { Modal } from "../../components/ui/modal";
import { SelectionHighlight, SelectionHighlightItem, moveSelectionFocus } from "../../components/ui/selection-list";
import type { SourceDocument } from "../workspace/workspace-types";

type DocumentAction = {
  key: string;
  label: string;
  icon: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  run: () => void;
};

/**
 * 文档行操作菜单。
 *
 * 把过去常驻在行尾的多个图标收成一个「更多」入口，避免每行出现 3–5 个
 * 同等权重的按钮。菜单沿用现有 Modal 锚定模式：定位、外部点击、Escape
 * 与焦点返回都由 Dialog 承担，条目使用 SelectionHighlight 的滑动高亮与
 * 方向键导航。危险操作始终排在最后。
 *
 * Args:
 *   doc: 当前行文档，用于生成无障碍名称。
 *   trash: 当前是否在回收站视图，决定「恢复」还是「移至回收站」。
 *   busy: 是否正在执行其它操作，用于禁用条目。
 *   canEdit: 当前账号是否可编辑，只读时隐藏写操作。
 *   onPreview/onDelete/onRetry/onCancel/onReplace: 各动作回调。
 */
export function DocumentRowMenu({
  doc,
  trash,
  busy,
  canEdit,
  onPreview,
  onDelete,
  onRetry,
  onCancel,
  onReplace,
  onUpgrade,
}: {
  doc: SourceDocument;
  trash: boolean;
  busy: boolean;
  canEdit: boolean;
  onPreview: () => void;
  onDelete: () => void;
  onRetry: () => void;
  onCancel: () => void;
  onReplace: () => void;
  onUpgrade: () => void;
}) {
  const triggerId = `document-actions-${doc.id}`;
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const jobState = doc.job?.state;
  const retryable = !!doc.job && ["failed", "cancelled"].includes(jobState ?? "")
    && doc.job.failure?.code !== "needs_reconciliation"
    && (jobState === "cancelled" || doc.job.failure?.retryable !== false);
  const running = !!doc.job && ["queued", "running"].includes(jobState ?? "");

  const actions: DocumentAction[] = [
    { key: "preview", label: "查看原文", icon: <BookOpen size={15} />, run: onPreview },
  ];
  if (!trash && canEdit) {
    if (doc.search_mode === "economy" && doc.status === "ready") {
      if (!running && doc.job?.failure?.code !== "needs_reconciliation") actions.push({
        key: "upgrade", label: retryable || jobState === "failed" ? "重试升级" : "升级为智能模式",
        icon: <RotateCcw size={15} />, disabled: busy, run: onUpgrade,
      });
    } else if (retryable) actions.push({ key: "retry", label: "重试处理", icon: <RotateCcw size={15} />, disabled: busy, run: onRetry });
    if (running) actions.push({ key: "cancel", label: "取消处理", icon: <XCircle size={15} />, disabled: busy, run: onCancel });
    actions.push({
      key: "replace",
      label: "替换原件",
      icon: <Upload size={15} />,
      disabled: busy || !doc.content_hash,
      run: onReplace,
    });
  }
  if (canEdit) {
    actions.push({
      key: "delete",
      label: trash ? "恢复文档" : "移至回收站",
      icon: trash ? <RotateCcw size={15} /> : <Trash2 size={15} />,
      danger: !trash,
      disabled: busy,
      run: onDelete,
    });
  }
  const firstAction = actions[0]?.key ?? "preview";

  return <>
    <Tooltip content="更多操作">
      <button
        type="button"
        id={triggerId}
        className="icon-button document-row-menu-trigger"
        aria-label={`${doc.filename} 的更多操作`}
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        onClick={(event) => {
          setHovered(null);
          const target = event.currentTarget;
          setAnchor((open) => (open ? null : target));
        }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" || anchor) return;
          event.preventDefault();
          setAnchor(event.currentTarget);
        }}
      >
        <MoreHorizontal size={16} />
      </button>
    </Tooltip>
    {anchor && (
      <Modal
        title={`${doc.filename} 的操作`}
        anchor={anchor}
        anchorWidth={176}
        anchorAlign="end"
        anchorMotion="menu"
        initialFocusSelector='[role="menuitem"]:not(:disabled)'
        restoreFocusSelector={`[id="${triggerId}"]`}
        onClose={() => setAnchor(null)}
      >
        <SelectionHighlight value={hovered ?? firstAction} onValueChange={setHovered}>
          <div
            className="document-row-menu"
            role="menu"
            aria-label={`${doc.filename} 的操作`}
            onKeyDown={(event) => { if (moveSelectionFocus(event, '[role="menuitem"]:not(:disabled)')) setHovered(null); }}
          >
            {actions.map((action) => (
              <SelectionHighlightItem key={action.key} value={action.key}>
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={action.key === firstAction ? 0 : -1}
                  className={action.danger ? "document-row-menu-item danger" : "document-row-menu-item"}
                  disabled={action.disabled}
                  onFocus={() => setHovered(action.key)}
                  onClick={() => { setAnchor(null); action.run(); }}
                >
                  {action.icon}
                  <span>{action.label}</span>
                </button>
              </SelectionHighlightItem>
            ))}
          </div>
        </SelectionHighlight>
      </Modal>
    )}
  </>;
}
