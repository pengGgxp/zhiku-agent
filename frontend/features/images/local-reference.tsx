import { useEffect, useState } from "react";
import { Dialog } from "../../components/ui/dialog";
import { directUpload, discardUpload } from "../resources/direct-upload";

export type Resource = { id: string; version: number; revision?: string; name: string };
export type UploadResult = Resource | "failed" | "retrying";
type Local = { key: string; file: File };
export type Reference = (Resource & { local?: Local; failed?: false }) |
  { name: string; local: Local; id?: undefined; version?: undefined; failed?: boolean };

export function isReady(ref: Reference): ref is Resource {
  return !!ref.id?.trim() && typeof ref.version === "number" && Number.isSafeInteger(ref.version) && ref.version > 0;
}

const target = { source: "resource_upload", directory: "", conflict: "keep_both" } as const;

export function LocalReference({ local, account, finish }: {
  local: Local; account: string; finish: (key: string, result: UploadResult) => void;
}) {
  const { key, file } = local;
  const [url, setUrl] = useState("");
  const [opened, setOpened] = useState(false);
  const [attempt, retry] = useState(0);
  const [status, setStatus] = useState("准备上传");
  useEffect(() => {
    const src = URL.createObjectURL(file);
    setUrl(src);
    return () => {
      URL.revokeObjectURL(src);
      discardUpload(file, account, target);
    };
  }, [file, account]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    // 等待挂载稳定，避免开发模式重复挂载时创建两次上传。
    async function upload() {
      if (signal.aborted) return;
      try {
        const saved = await directUpload<{ id: string; version: number; revision: string; path: string }>(file, account, target, signal,
          bytes => setStatus(`上传中 ${Math.floor(bytes * 100 / file.size)}%`), () => setStatus("正在确认"));
        if (signal.aborted) return;
        const resource = { id: saved.id, version: saved.version, revision: saved.revision, name: saved.path.split("/").at(-1) || file.name };
        if (!isReady(resource)) throw Error();
        finish(key, resource);
        setStatus("已就绪");
      } catch {
        if (signal.aborted) return;
        setStatus("上传失败");
        finish(key, "failed");
      }
    }
    queueMicrotask(upload);
    return () => controller.abort();
  }, [key, file, account, attempt, finish]);

  return <div data-generated-preview={key} className="inline-file-image studio-local">
    <button className="inline-image-open" aria-label={`放大图片 ${file.name}`} onClick={() => setOpened(true)}>
      {url && <img src={url} alt={file.name} />}
    </button>
    <div role="status">{status}{status === "上传失败" && <button onClick={() => {
      finish(key, "retrying"); setStatus("准备上传"); retry(n => n + 1);
    }}>重试</button>}</div>
    {opened && <Dialog wide title={file.name} onClose={() => setOpened(false)} restoreFocusSelector={`[data-generated-preview="${key}"] button`}>
      <img className="studio-local-preview" src={url} alt={file.name} />
    </Dialog>}
  </div>;
}
