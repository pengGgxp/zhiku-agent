import { useEffect, useRef, useState } from "react";
import { ApiError } from "../../lib/http/api";
import { directUpload, discardUpload } from "./direct-upload";

export function UploadProgress({ bytes, file, confirming }: { bytes: number; file: File; confirming?: boolean }) {
  return <span style={{ display: "flex", gap: 6, alignItems: "center", minWidth: 0 }}>
    <progress aria-label={`${file.name} 上传进度`} max={file.size || 1} value={bytes}
      style={{ width: "5rem", maxWidth: "50%", height: 8 }} />
    {confirming ? "正在确认" : `${Math.floor(bytes / (file.size || 1) * 100)}%`}
  </span>;
}

type Task = { file: File; directory: string; bytes: number; confirming?: boolean; error?: string; conflict?: { revision?: string };
  retry: (choice?: "keep_both" | "replace") => void };

export function useResourceUploads(account: string, refresh: (path: string) => Promise<unknown>) {
  const [task, setTask] = useState<Task>();
  const [uploadRevision, setUploadRevision] = useState(0);
  const active = useRef<AbortController | null>(null);
  const publishing = useRef(false);
  useEffect(() => () => active.current?.abort("pause"), [account]);
  function cancel() {
    if (publishing.current) return;
    if (task?.error) discardUpload(task.file, account, { source: "resource_upload", directory: task.directory });
    active.current?.abort();
    active.current = null;
    setTask(undefined);
  }
  async function upload(files: File[], directory: string, conflict: "error" | "keep_both" | "replace" = "error", revision?: string) {
    if (active.current || !files.length) return;
    const controller = new AbortController();
    active.current = controller;
    try {
      for (const [index, file] of files.entries()) {
        if (controller.signal.aborted) return;
        const current: Task = { file, directory, bytes: 0, retry: () => void upload(files.slice(index), directory, conflict, revision) };
        setTask(current);
        try {
          await directUpload(file, account, { source: "resource_upload", directory, conflict, revision },
            controller.signal, bytes => { if (!controller.signal.aborted) setTask({ ...current, bytes }); },
            () => {
              publishing.current = true;
              setTask({ ...current, bytes: file.size, confirming: true });
            });
        } catch (cause) {
          if (controller.signal.aborted) return;
          const clash = cause instanceof ApiError
            ? (cause.detail as { conflicts?: { revision?: string }[] })?.conflicts?.[0] : undefined;
          setTask({ ...current, conflict: clash, error: clash ? "存在同名文件" : cause instanceof Error ? cause.message : "上传失败",
            retry: choice => void upload(files.slice(index), directory, choice ?? conflict, choice ? clash?.revision : revision) });
          return;
        } finally { publishing.current = false; }
        conflict = "error";
        revision = undefined;
      }
      setTask(undefined);
    } finally {
      if (active.current === controller) active.current = null;
      setUploadRevision(previous => previous + 1);
      await refresh(directory);
    }
  }
  const panel = task && <div role="status" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
    <span style={{ overflowWrap: "anywhere" }}>{task.file.name}</span>
    {task.error || <UploadProgress bytes={task.bytes} file={task.file} confirming={task.confirming} />}
    {task.conflict ? <>
      <button type="button" className="secondary" onClick={() => task.retry("keep_both")}>保留两份</button>
      {task.conflict.revision && <button type="button" className="secondary" onClick={() => task.retry("replace")}>替换</button>}
    </> : task.error && <button type="button" className="secondary" onClick={() => task.retry()}>重试</button>}
    {!task.confirming && <button type="button" className="secondary" onClick={cancel}>{task.error ? "关闭" : "取消"}</button>}
  </div>;
  return { upload, panel, busy: !!task, uploadRevision };
}
