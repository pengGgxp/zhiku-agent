import { useEffect, useRef, useState } from "react";
import { BookOpen, MessageSquarePlus, Save } from "lucide-react";
import { Dialog } from "../../components/ui/dialog";
import { Tooltip } from "../../components/ui/tooltip";
import { request } from "../../lib/http/api";
import { ChatWorkspace, type ReaderChat } from "../chat/chat-workspace";
import { linkResourceByPath } from "./direct-file";
import type { ResourceFile } from "./resource-library";
import { FilePreview } from "./resource-preview";

type Props = {
  scope: string; preview: { path: string; name: string; item?: ResourceFile } | null; references: ResourceFile[];
  onClose: () => void; onSaved: () => Promise<unknown>;
};

export function ResourceReader({ scope, preview, references, onClose, onSaved }: Props) {
  const [files, setFiles] = useState(references);
  const [conversation, setConversation] = useState<string | null>(null);
  const [quote, setQuote] = useState<ReaderChat["quote"]>();
  const [chat, setChat] = useState(!preview);
  const [selection, setSelection] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [downloadTarget, setDownloadTarget] = useState<HTMLDivElement | null>(null);
  const paper = useRef<HTMLDivElement>(null);
  useEffect(() => {
    function update() {
      const range = window.getSelection();
      setSelection(range && paper.current?.contains(range.anchorNode) && paper.current.contains(range.focusNode)
        ? range.toString().trim() : "");
    }
    document.addEventListener("selectionchange", update);
    return () => document.removeEventListener("selectionchange", update);
  }, []);
  async function ask() {
    if (!preview) return;
    setBusy(true); setMessage("");
    try {
      const source = files[0] ?? preview.item ?? await linkResourceByPath(preview.path);
      if (!files.length) setFiles([source]);
      if (selection) setQuote({ text: selection, documentId: source.id, focus: true });
      setChat(true);
      window.getSelection()?.removeAllRanges();
    } catch (cause) { setMessage(cause instanceof Error ? cause.message : "无法引用文件，请重试"); }
    finally { setBusy(false); }
  }
  async function save() {
    if (!preview || !selection) return;
    const body = new FormData();
    body.set("file", new File([selection], `${preview.name}-摘录.md`, { type: "text/markdown" }));
    body.set("directory", preview.path.split("/").slice(0, -1).join("/"));
    body.set("conflict", "keep_both");
    body.set("request_id", crypto.randomUUID());
    setBusy(true); setMessage("");
    try {
      const saved = await request<ResourceFile>("/resources", { method: "POST", body });
      setMessage(`已保存到 ${saved.path}`);
      await onSaved();
    } catch (cause) { setMessage(cause instanceof Error ? cause.message : "保存失败，请重试"); }
    finally { setBusy(false); }
  }
  const actions = preview && <div className="resource-reader-actions" onMouseDown={event => event.preventDefault()}>
      {selection && <Tooltip content="保存摘录"><button className="icon-button" aria-label="保存摘录" disabled={busy} onClick={() => void save()}><Save size={16}/></button></Tooltip>}
      <button className="resource-reader-ask" disabled={busy} onClick={() => {
        if (chat && !selection) setChat(false); else void ask();
      }}>{chat && !selection ? <BookOpen size={16}/> : <MessageSquarePlus size={16}/>}{selection ? "引用选段" : chat ? "返回阅读" : "问 Agent"}</button>
      <div ref={setDownloadTarget} className="resource-reader-download"/>
    </div>;
  return <Dialog fullScreen title={preview?.name ?? "问 Agent"} onClose={onClose} busy={busy} headerActions={actions}
    initialFocusSelector='.modal-heading button[aria-label="关闭"]'>
    {message && <div className="resource-reader-message" role="status">{message}</div>}
    <div className="resource-reading" data-chat={chat}>
      {preview && <div ref={paper} className="resource-paper">
        <FilePreview embedded downloadTarget={downloadTarget} file={preview.item ? { type: "resource", id: preview.item.id, name: preview.name }
          : { type: "resource-path", path: preview.path, name: preview.name }} scope={scope} onClose={onClose}/>
      </div>}
      {!!files.length && <aside hidden={!chat} className="resource-agent">
        <ChatWorkspace libraries={[]} libraryId={null} conversationId={conversation} libraryLoading={false} libraryError={false}
          reader={{ documents: [], resources: files.map(({ id, path, content_type, size_bytes }) => ({
            id, path, content_type, size_bytes, filename: path.split("/").pop() || path,
          })), quote, onCreated: setConversation, onCitation: (_, __, fallback) => fallback() }}/>
      </aside>}
    </div>
  </Dialog>;
}
