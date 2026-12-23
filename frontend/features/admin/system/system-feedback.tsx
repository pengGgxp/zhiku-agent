/** 系统管理分组共用的表单与反馈控件。
 *
 * 依据 docs/admin-experience.md 第 7 节（状态语义）与第 8 节（键盘、触控、响应式）：
 * - 危险操作必须先确认再执行，确认框支持 Escape 关闭、焦点返回触发元素；
 * - 表单提交期间禁止重复提交，同时保留失败原因，不把失败显示为成功。
 */

"use client";

import type { ReactNode } from "react";

/**
 * 危险操作确认按钮组：次按钮取消，危险按钮确认。
 *
 * Args:
 *   onCancel: 取消回调，不执行任何改动。
 *   onConfirm: 确认回调，通常在这里执行危险操作。
 *   confirmLabel: 确认按钮文案，默认「确认」。
 *   cancelLabel: 取消按钮文案，默认「取消」。
 *   busy: 确认提交进行中，两个按钮都禁用并显示等待文案。
 *   children: 可选的确认说明内容，渲染在按钮组之前。
 *
 * Examples:
 *   <ConfirmActions onCancel={() => setOpen(false)} onConfirm={run} confirmLabel="确认清除" />
 */
export function ConfirmActions({
  onCancel,
  onConfirm,
  confirmLabel = "确认",
  cancelLabel = "取消",
  busy = false,
  children,
}: {
  onCancel: () => void;
  onConfirm: () => void;
  confirmLabel?: string;
  cancelLabel?: string;
  busy?: boolean;
  children?: ReactNode;
}) {
  return (
    <>
      {children}
      <div className="modal-actions admin-system-actions">
        <button type="button" className="secondary" onClick={onCancel} disabled={busy}>
          {cancelLabel}
        </button>
        <button type="button" className="danger" onClick={onConfirm} disabled={busy}>
          {busy ? "处理中…" : confirmLabel}
        </button>
      </div>
    </>
  );
}

/**
 * 保存/操作结果的内联反馈条。
 *
 * 成功用语义成功色，失败用语义危险色并带 role="alert"，让辅助技术也能读到。
 * 文案由调用方给出，说明发生了什么和管理员下一步能做什么。
 *
 * Args:
 *   kind: 反馈类型，`success` 或 `error`。
 *   message: 反馈文案。
 *
 * Examples:
 *   <Feedback kind="success" message="支付设置已保存" />
 */
export function Feedback({ kind, message }: { kind: "success" | "error"; message: string }) {
  return (
    <p className={`admin-system-feedback ${kind}`} role={kind === "success" ? "status" : "alert"}>
      {message}
    </p>
  );
}
