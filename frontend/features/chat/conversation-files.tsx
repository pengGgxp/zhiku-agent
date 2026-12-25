"use client";

import { createContext, useCallback, useContext, useId, useState, type ReactNode } from "react";
import { Download, FileText, Loader2 } from "lucide-react";
import { downloadFile } from "../../lib/http/api";
import { MessageGallery } from "./message-gallery";
import { Tooltip } from "../../components/ui/tooltip";
import { activityFiles, activityItem, type ToolEvent } from "./conversation-display";
import { latestImageTask } from "../images/image-task-state";
import type { ImageTaskResult } from "../images/image-task-result";
import { plainLinkClick, useResourceFilePreview } from "../resources/resource-file-link";
import type { WorkspaceFileReference } from "../resources/workspace-file-link";
import "./conversation-files.css";

type FileContextValue = ReturnType<typeof useResourceFilePreview> & {
  updateImage: (value: ImageTaskResult) => void;
  available: WorkspaceFileReference[];
  inline: Record<string, string>;
  markInline: (slot: string, id?: string) => void;
};
const FileContext = createContext<FileContextValue | null>(null);
export const useMessageFiles = () => useContext(FileContext);

const imagePattern = /\.(png|jpe?g|webp|gif|avif|bmp)$/i;
const fileName = (path: string) => path.split("/").at(-1) || path;

export function MessageFileProvider({ scope, events = [], children }: { scope: string; events?: ToolEvent[]; children: ReactNode }) {
  const preview = useResourceFilePreview(scope);
  const [images, setImages] = useState<Record<string, ImageTaskResult>>({});
  const updateImage = useCallback((value: ImageTaskResult) => setImages(old => ({
    ...old, [value.task_id]: old[value.task_id] ? latestImageTask(old[value.task_id], value) : value,
  })), []);
  const [inline, setInline] = useState<Record<string, string>>({});
  const markInline = useCallback((slot: string, id?: string) => setInline(previous => {
    const next = { ...previous };
    if (id) next[slot] = id;
    else delete next[slot];
    return next;
  }), []);
  const available = activityFiles(events.map(event => activityItem({
    ...event, image_task: event.image_task
      ? latestImageTask(event.image_task, images[event.image_task.task_id]) : undefined,
  }))).filter(file => file.availability !== "missing");
  return <FileContext.Provider value={{ ...preview, available, inline, markInline, updateImage }}>
    {children}{preview.preview}
  </FileContext.Provider>;
}

export function MessageFiles() {
  const context = useMessageFiles()!;
  const [downloadError, setDownloadError] = useState("");
  const listId = useId();
  const { available, inline } = context;
  // 图片在消息里直接显示缩略内容，下载放在查看器；下方文件区只列其他文件，避免同一资源出现两个入口。
  const images = available.filter(file => imagePattern.test(fileName(file.path)) && !Object.values(inline).includes(file.id));
  const documents = available.filter(file => !imagePattern.test(fileName(file.path)));
  return <>
    <MessageGallery files={images.map(file => ({ type: "resource", id: file.id, version: file.version, name: fileName(file.path) }))} />
    {documents.length > 0 && <div className="message-files" role="group" aria-label="本轮文件">
      {documents.map(file => {
        const name = fileName(file.path);
        return <div key={file.id} className="message-file-item">
          <div className="message-file-actions"><a className="message-file" href={file.url || `/resources?file=${encodeURIComponent(file.id)}`}
            data-file-preview-trigger={`${listId}-${file.id}`}
            title={file.path} aria-label={`查看文件：${file.path}`} aria-busy={context.busyId === file.id}
            onClick={event => { if (plainLinkClick(event)) { event.preventDefault(); void context.open(file.id, event.currentTarget); } }}>
            {context.busyId === file.id ? <Loader2 size={17} className="spin" aria-hidden="true" /> : <FileText size={17} aria-hidden="true" />}
            <span className="message-file-name">{name}</span>
          </a><Tooltip content={`下载 ${name}`}><button type="button" className="icon-button" aria-label={`下载 ${name}`} onClick={() => void downloadFile(`/resources/${file.id}/download`, name).catch(() => setDownloadError("下载失败，请重试"))}><Download size={17} aria-hidden="true" /></button></Tooltip></div></div>;
      })}
    </div>}
    {context.error && <p className="message-file-error" role="alert">{context.error}</p>}
    {downloadError && <p className="message-file-error" role="alert">{downloadError}</p>}
  </>;
}
