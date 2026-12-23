import { useEffect, useRef } from "react";
import { Loader2 } from "lucide-react";
import { Dialog } from "../../../components/ui/dialog";
import { joinPath, parentPath } from "./willow-entries";

export type CreateState =
  | { mode: "create"; kind: "directory" | "file"; parent: string; value: string }
  | { mode: "rename"; kind: "directory" | "file"; path: string; value: string }
  | null;

export function WillowNameDialog({ create, createBusy, createError, setCreate, close, submitCreate }: {
  create: NonNullable<CreateState>;
  createBusy: boolean;
  createError: string;
  setCreate: (value: NonNullable<CreateState>) => void;
  close: () => void;
  submitCreate: () => void;
}) {
  const createInput = useRef<HTMLInputElement>(null);
  // 新建/重命名对话框打开后把焦点放进名称输入框。
  useEffect(() => {
    if (!create) return;
    const frame = requestAnimationFrame(() => {
      createInput.current?.focus();
      createInput.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [create]);

  return (
    <Dialog
      title={create.mode === "create"
        ? (create.kind === "directory" ? "新建文件夹" : "新建文本文档")
        : `重命名${create.kind === "directory" ? "文件夹" : "文件"}`}
      busy={createBusy}
      onClose={close}
    >
      <form
        className="workspace-dialog-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submitCreate();
        }}
      >
        <label>
          {create.mode === "create" ? "名称" : "新名称"}
          <input
            ref={createInput}
            value={create.value}
            aria-label="名称"
            spellCheck={false}
            autoComplete="off"
            disabled={createBusy}
            onChange={(event) => setCreate({ ...create, value: event.target.value })}
          />
        </label>
        {/*
          保存位置是名称输入的辅助说明，不是下一个字段：与输入框贴得比字段之间更近，
          路径值单独提为正文色，避免「保存到.x」连成一串读不出落点。
        */}
        <p className="willow-dialog-path">
          {"保存到 "}
          <span className="willow-dialog-path-value">
            {create.mode === "create" ? joinPath(create.parent, "") || "我的资源" : parentPath(create.path) || "我的资源"}
          </span>
        </p>
        {createError ? <p className="willow-dialog-error" role="alert">{createError}</p> : null}
        <div className="modal-footer">
          <button type="button" className="secondary" disabled={createBusy} onClick={close}>取消</button>
          <button type="submit" className="primary" disabled={createBusy}>
            {createBusy ? <><Loader2 size={16} className="spin" aria-hidden="true" />正在保存</> : create.mode === "create" ? "创建" : "保存"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
