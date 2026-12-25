"use client";

import { useEffect, useRef, useState } from "react";
import { AtSign, Download, FileAudio, FileImage, FileText, Files, Film, Loader2, Plus, RotateCw, Upload, X } from "lucide-react";
import { downloadFile, request } from "../../lib/http/api";
import { Tooltip } from "../../components/ui/tooltip";
import { Modal } from "../../components/ui/modal";
import { WillowExplorer } from "../resources/willow/willow-explorer";
import type { ResourceFile } from "../resources/willow/willow-api";
import { ResourceNotice } from "../resources/resource-notice";
import { directUpload, discardUpload } from "../resources/direct-upload";
import { UploadProgress } from "../resources/upload-progress";
import { FilePreview } from "../resources/resource-preview";
import { MessageGallery } from "./message-gallery";
import { audioExtensions, documentExtensions, imageExtensions, videoExtensions } from "./attachment-formats";
import { mediaKind, pdfModeLabel, validateMediaBatch,
  type ChatAttachment, type MediaModel, type PdfInputMode } from "./agent-media";
import { useAuth } from "../auth/session";
// 资源选择器与正式资源页共用同一个组件。组件自身不带样式，页面那边是逐页
// import 的；聊天弹窗里也要引入，否则选择器进来是一堆没有布局的原生列表。
import "@svar-ui/react-filemanager/all.css";
import "../resources/willow/willow.css";
import "../resources/willow/willow-menu.css";
import "./chat-attachments.css";

export type { ChatAttachment } from "./agent-media";
type DraftAttachment = {
  key: string; file: File; attachment?: ChatAttachment; status: "uploading" | "ready" | "failed"; error?: string;
  existing?: boolean; bytes?: number; confirming?: boolean;
};
const fileInfo = (file: File) => ({ name: file.name, size: file.size, contentType: file.type });
function size(bytes: number) {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.ceil(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function useChatAttachments() {
  const { session } = useAuth();
  const [items, setItems] = useState<DraftAttachment[]>([]);
  const current = useRef(items);
  current.current = items;
  const controllers = useRef(new Map<string, AbortController>());
  const revision = useRef(0);
  function reset(discard = true) {
    revision.current++;
    controllers.current.forEach(controller => controller.abort());
    controllers.current.clear();
    current.current = [];
    setItems([]);
  }
  useEffect(() => () => {
    revision.current++;
    controllers.current.forEach(controller => controller.abort("pause"));
  }, []);
  async function upload(item: DraftAttachment) {
    const epoch = revision.current;
    const controller = new AbortController();
    controllers.current.set(item.key, controller);
    setItems(values => values.map(value => value.key === item.key ? { ...value, bytes: 0, status: "uploading", error: undefined } : value));
    try {
      const attachment = await directUpload<ChatAttachment>(item.file, session?.user.id ?? "", { source: "chat_upload" },
        controller.signal, bytes => setItems(values => values.map(value => value.key === item.key ? { ...value, bytes } : value)),
        () => setItems(values => values.map(value => value.key === item.key ? { ...value, confirming: true } : value)));
      if (epoch === revision.current && !controller.signal.aborted)
        setItems(values => values.map(value => value.key === item.key ? { ...value, attachment, status: "ready" } : value));
    } catch (error) {
      if (epoch === revision.current && !controller.signal.aborted)
        setItems(values => values.map(value => value.key === item.key ? { ...value, status: "failed", confirming: false,
          error: error instanceof Error ? error.message : "上传失败，请重试" } : value));
    } finally {
      if (controllers.current.get(item.key) === controller) controllers.current.delete(item.key);
    }
  }
  function add(files: File[], model?: MediaModel) {
    const error = validateMediaBatch(files.map(fileInfo), current.current.map(item => item.file), model);
    if (error || !files.length) return error;
    const next = files.map(file => ({ key: crypto.randomUUID(), file, status: "uploading" as const }));
    current.current = [...current.current, ...next];
    setItems(current.current);
    next.forEach(item => void upload(item));
    return "";
  }
  function remove(item: DraftAttachment) {
    if (item.status === "failed") discardUpload(item.file, session.user.id, { source: "chat_upload" });
    if (!item.confirming) controllers.current.get(item.key)?.abort();
    current.current = current.current.filter(value => value.key !== item.key);
    setItems(values => values.filter(value => value.key !== item.key));
  }
  async function selectResource(item: ResourceFile, model?: MediaModel) {
    const epoch = revision.current;
    const source = { name: item.path, size: item.size_bytes, contentType: item.content_type };
    const assertAvailable = () => {
      const error = validateMediaBatch([source], current.current.map(value => value.file), model);
      if (error) throw new Error(error);
      if (current.current.some(value => value.attachment?.resource_id === item.id)) throw new Error("此资源已添加");
    };
    assertAvailable();
    const attachment = await request<ChatAttachment>(`/resources/${item.id}/attachment`, { method: "POST" });
    if (revision.current !== epoch) return;
    assertAvailable();
    const file = new File([], attachment.filename, { type: attachment.content_type });
    Object.defineProperty(file, "size", { value: attachment.size_bytes });
    const next: DraftAttachment = { key: crypto.randomUUID(), file, attachment, status: "ready", existing: true };
    current.current = [...current.current, next]; setItems(current.current);
  }
  function restore(references: ChatAttachment[]) {
    reset(false);
    merge(references.filter(item => item.resource_id && item.available !== false));
  }
  function merge(references: ChatAttachment[]) {
    const key = (item: ChatAttachment) => item.resource_id ?? item.id;
    const known = new Set(current.current.flatMap(item => item.attachment ? [key(item.attachment)] : []));
    const restored: DraftAttachment[] = [];
    for (const attachment of references) {
      if (known.has(key(attachment))) continue;
      known.add(key(attachment));
      const file = new File([], attachment.filename, { type: attachment.content_type });
      Object.defineProperty(file, "size", { value: attachment.size_bytes });
      restored.push({ key: crypto.randomUUID(), file, attachment, status: "ready", existing: true });
    }
    current.current = [...current.current, ...restored]; setItems(current.current);
  }
  const limitError = items.length > 6 ? "每次最多添加 6 个附件" : "";
  return { items, add, selectResource, remove, retry: upload, reset, restore, merge, limitError,
    ready: items.flatMap(item => item.attachment ? [item.attachment] : []),
    blocked: !!limitError || items.some(item => item.status !== "ready") };
}

function LocalThumbnail({ file }: { file: File }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    const source = URL.createObjectURL(file);
    setUrl(source);
    return () => URL.revokeObjectURL(source);
  }, [file]);
  return <img src={url || undefined} alt="" />;
}

export function DraftAttachments({ items, disabled, onRemove, onRetry, modes }: {
  items: DraftAttachment[]; disabled: boolean; onRemove: (item: DraftAttachment) => void; onRetry: (item: DraftAttachment) => void;
  modes: Record<string, PdfInputMode>;
}) {
  if (!items.length) return null;
  return <><ResourceNotice /><ul className="chat-attachments" aria-label="待发送附件" aria-live="polite">{items.map(item => {
    const kind = item.attachment?.kind ?? mediaKind(item.file.name, item.file.type);
    const mode = item.attachment && modes[item.attachment.id];
    const label = item.attachment?.reference_only ? "工作区引用" : mode ? pdfModeLabel(mode) : kind === "audio" ? "音频" : kind === "video" ? "视频" : "";
    return <li key={item.key}>
    <span className="chat-attachment-thumb">{kind === "image" ? item.existing || item.file.size > 10 * 1024 ** 2 ? <FileImage size={22} /> : <LocalThumbnail file={item.file} />
      : kind === "audio" ? <FileAudio size={22} /> : kind === "video" ? <Film size={22} /> : <FileText size={22} />}</span>
    <span className="chat-attachment-copy"><strong title={item.file.name}>{item.file.name}</strong>
      <small className={item.error ? "form-error" : ""}>{item.status === "uploading" ? <UploadProgress file={item.file} bytes={item.bytes ?? 0} confirming={item.confirming} /> : item.error || [label, size(item.file.size)].filter(Boolean).join(" · ")}</small></span>
    {item.status === "uploading" && <Loader2 size={15} className="spin" aria-label="正在上传" />}
    {item.status === "failed" && <Tooltip content="重试上传"><button type="button" disabled={disabled}
      aria-label={`重试上传 ${item.file.name}`} onClick={() => onRetry(item)}><RotateCw size={16} /></button></Tooltip>}
    <Tooltip content={item.status === "uploading" && !item.confirming ? "取消上传" : "移除附件"}><button type="button" disabled={disabled} aria-label={`${item.status === "uploading" && !item.confirming ? "取消上传" : "移除"} ${item.file.name}`}
      onClick={() => onRemove(item)}><X size={16} /></button></Tooltip>
  </li>; })}</ul></>;
}

function SentAttachment({ item }: { item: ChatAttachment }) {
  const { session } = useAuth();
  const [error, setError] = useState("");
  const [open, setOpen] = useState(false);
  const file = { type: "attachment" as const, id: item.id, name: item.filename };
  const scope = session.user.id;
  const label = item.reference_only ? "工作区引用" : item.input_mode ? pdfModeLabel(item.input_mode) : item.kind === "audio" ? "音频" : item.kind === "video" ? "视频" : "";
  async function download() {
    setError("");
    try { await downloadFile(`/chat/attachments/${encodeURIComponent(item.id)}/content`, item.filename); }
    catch (e) { setError(e instanceof Error ? e.message : "下载失败，请重试"); }
  }
  return <li data-attachment-preview={item.id}>
    <button type="button" className="chat-attachment-open" disabled={item.available === false}
      onClick={() => item.kind === "audio" ? void download() : setOpen(true)} aria-label={item.kind === "audio" ? `下载音频 ${item.filename}` : `查看 ${item.filename}`}>
      <span className="chat-attachment-thumb">{item.kind === "audio" ? <FileAudio size={22} /> : item.kind === "video" ? <Film size={22} /> : <FileText size={22} />}</span>
      <span className="chat-attachment-copy"><strong>{item.filename}</strong><small>{item.available === false ? "资源已删除" : error || [label, size(item.size_bytes)].filter(Boolean).join(" · ")}</small></span>
    </button>
    {item.kind !== "audio" && <Tooltip content={`下载 ${item.filename}`}><button type="button" className="icon-button" disabled={item.available === false} aria-label={`下载 ${item.filename}`} onClick={() => void download()}><Download size={17} /></button></Tooltip>}
    {open && <FilePreview file={file} scope={scope} onClose={() => setOpen(false)} restoreFocusSelector={`[data-attachment-preview="${item.id}"] .chat-attachment-open`} />}
  </li>;
}

export function MessageAttachments({ items }: { items?: ChatAttachment[] }) {
  if (!items?.length) return null;
  const visibleImage = (item: ChatAttachment) => item.kind === "image" && !item.reference_only && item.available !== false;
  const files = items.filter(item => !visibleImage(item));
  return <>
    <MessageGallery sent files={items.filter(visibleImage).map(item => ({ type: "attachment", id: item.id, name: item.filename }))} />
    {!!files.length && <ul className="chat-attachments chat-sent-attachments" aria-label="消息附件">
      {files.map(item => <SentAttachment key={item.id} item={item} />)}
    </ul>}
  </>;
}

export function AttachmentButton({ disabled, add, select, mention }: { disabled: boolean; add: (files: File[]) => void;
  mention: () => void;
  select: (item: ResourceFile) => Promise<void> }) {
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const nextFocus = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  const [library, setLibrary] = useState(false);
  const formats = [imageExtensions, documentExtensions, videoExtensions, audioExtensions].join(",");
  return <><input ref={input} type="file" className="chat-attachment-input" accept={formats} multiple
    tabIndex={-1} disabled={disabled} onChange={event => { add(Array.from(event.target.files ?? [])); event.target.value = ""; }} />
    <Tooltip content="添加附件或引用资料"><button ref={trigger} type="button" className="chat-attach-button" disabled={disabled}
      aria-label="添加附件或引用资料" aria-expanded={open} aria-haspopup="dialog" onClick={() => { nextFocus.current = null; setOpen(value => !value); }}><Plus size={19} /></button></Tooltip>
    {open && <Modal title="添加资料" anchor={trigger.current} anchorMotion="menu" anchorWidth={284} anchorFocusRef={nextFocus}
      initialFocusSelector=".composer-source-menu > button" onClose={() => setOpen(false)}>
      <div className="composer-source-menu">
        <button type="button" onClick={() => { setOpen(false); input.current?.click(); }}><Upload size={16} />上传文件</button>
        <button type="button" onClick={() => { setOpen(false); setLibrary(true); }}><Files size={16} />从我的资源添加附件</button>
        <hr />
        <button type="button" onClick={() => {
          nextFocus.current = trigger.current?.form?.querySelector("textarea") ?? null;
          setOpen(false);
          mention();
        }}><AtSign size={16} />引用知识库或文档</button>
        <ResourceNotice />
      </div>
    </Modal>}
    {library && <Modal title="选择资源" wide restoreFocusSelector=".chat-attach-button" onClose={() => setLibrary(false)}>
      <WillowExplorer select={async item => { await select(item); setLibrary(false); }} />
    </Modal>}
  </>;
}
