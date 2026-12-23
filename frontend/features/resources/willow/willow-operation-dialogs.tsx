import { useState } from "react";
import { Dialog } from "../../../components/ui/dialog";
import type * as api from "./willow-api";

export type TransferRequest = {
  kind: "move" | "copy";
  paths: string[];
  destination: string;
  detail: api.TransferConflictDetail;
};

export function DeleteDialog({ preview, busy, close, confirmDelete }: {
  preview: api.DeletePreview; busy: boolean; close: () => void; confirmDelete: () => void;
}) {
  return (
    <Dialog title="删除确认" busy={busy} onClose={close}>
      <p>
        将删除 {preview.files} 个文件和 {preview.directories} 个文件夹，云电脑也将无法再访问这些内容。
      </p>
      <div className="modal-footer">
        <button type="button" className="secondary" onClick={close}>取消</button>
        <button type="button" className="danger" disabled={busy} onClick={() => void confirmDelete()}>确认删除</button>
      </div>
    </Dialog>
  );
}

export function TransferConflictDialog({ transfer, close, runTransfer }: {
  transfer: TransferRequest | null;
  close: () => void;
  runTransfer: (kind: "move" | "copy", paths: string[], destination: string,
    choice: "keep_both" | "replace", expected?: Record<string, string>) => Promise<void>;
}) {
  const [transferBusy, setTransferBusy] = useState(false);
  return (
    <Dialog open={transfer !== null} title="目标位置有同名项目" busy={transferBusy} onClose={close}>
      {transfer ? (
        <div className="willow-explorer-conflict">
          <p>以下项目在目标位置已经存在，请选择处理方式。</p>
          <ul>
            {transfer.detail.conflicts.map((item) => (
              <li key={`${item.kind}:${item.path}`}>
                <span>{item.path}</span>
                <em>{item.kind === "file" ? "文件" : item.kind === "directory" ? "文件夹" : "类型冲突"}</em>
              </li>
            ))}
          </ul>
          <div className="willow-explorer-conflict-actions">
            <button
              type="button"
              disabled={transferBusy}
              onClick={() => {
                const request = transfer;
                setTransferBusy(true);
                close();
                void runTransfer(request.kind, request.paths, request.destination, "keep_both").finally(() => setTransferBusy(false));
              }}
            >
              保留两份
            </button>
            {transfer.detail.conflicts.every((item) => item.kind !== "type_mismatch") ? (
              <button
                type="button"
                disabled={transferBusy}
                onClick={() => {
                  const request = transfer;
                  const expected: Record<string, string> = {};
                  request.detail.conflicts.forEach((item) => { if (item.revision) expected[item.path] = item.revision; });
                  setTransferBusy(true);
                  close();
                  void runTransfer(request.kind, request.paths, request.destination, "replace", expected).finally(() => setTransferBusy(false));
                }}
              >
                {transfer.detail.conflicts.some((item) => item.kind === "directory") ? "合并并替换" : "替换"}
              </button>
            ) : null}
            <button type="button" disabled={transferBusy} onClick={close}>取消</button>
          </div>
        </div>
      ) : null}
    </Dialog>
  );
}
