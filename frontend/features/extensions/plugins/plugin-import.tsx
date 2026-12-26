"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ChevronRight, Download, FileArchive, FolderOpen, Folders, Package } from "lucide-react";
import { ApiError, downloadFile } from "../../../lib/http/api";
import { Dialog } from "../../../components/ui/dialog";
import { fetchPluginPreview, installPlugin, PLUGINS_API, pluginFailure, pluginJson, pluginPreviewPath } from "./plugin-api";
import { PluginPreviewContents } from "./plugin-preview";
import { pluginUploadBody, type Plugin, type PluginPreview } from "./plugin-state";

export function PluginImport({ onClose, onInstall, restoreFocusSelector }: {
  onClose: () => void; onInstall: (plugin: Plugin) => void; restoreFocusSelector: string;
}) {
  const zip = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const active = useRef(false);
  const [path, setPath] = useState("");
  const [workspace, setWorkspace] = useState(false);
  const [dragging, setDragging] = useState(false);
  const lastChoice = useRef("zip");
  const [source, setSource] = useState<{ label: string; path: string; options: RequestInit }>();
  const [preview, setPreview] = useState<PluginPreview>();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [installBlocked, setInstallBlocked] = useState(false);

  useEffect(() => {
    if (preview) previewHeading.current?.focus();
  }, [preview]);

  function resetSource() {
    setPreview(undefined);
    setWorkspace(false);
    setSource(undefined);
    setError("");
    requestAnimationFrame(() => document.getElementById(`plugin-source-${lastChoice.current}`)?.focus());
  }

  async function run(label: string, fallback: string, operation: () => Promise<void>, blockOnConflict = false) {
    if (active.current) return;
    active.current = true;
    setBusy(label);
    setError("");
    try { await operation(); }
    catch (cause) {
      setError(pluginFailure(cause, fallback));
      if (blockOnConflict && cause instanceof ApiError && [404, 409].includes(cause.status)) setInstallBlocked(true);
    } finally { active.current = false; setBusy(""); }
  }

  function read(next: NonNullable<typeof source>) {
    void run("正在生成预览…", "无法预览插件，请检查目录或文件后重试。", async () => {
      setSource(next);
      setPreview(undefined);
      setInstallBlocked(false);
      setPreview(await fetchPluginPreview(next.path, next.options));
    });
  }

  function choose(files: File[], isFolder: boolean) {
    if (!files.length) return;
    lastChoice.current = isFolder ? "folder" : "zip";
    if (!isFolder && (files.length !== 1 || !/\.zip$/i.test(files[0].name))) {
      setSource(undefined); setError("请选择一个 ZIP 压缩包，或从文件夹导入。"); return;
    }
    const body = pluginUploadBody(files, isFolder);
    if (!body) { setSource(undefined); setError("无法读取文件夹中的路径，请重新选择或使用 ZIP。"); return; }
    read({ label: isFolder ? files[0].webkitRelativePath.split("/")[0] : files[0].name,
      path: `${PLUGINS_API}/preview`, options: { method: "POST", body } });
  }

  return <Dialog title={preview ? "确认插件内容" : "添加插件"} busy={Boolean(busy)} onClose={onClose} restoreFocusSelector={restoreFocusSelector}
    initialFocusSelector="#plugin-source-zip">
    <div className="plugin-dialog plugin-import">
      <div className="plugin-dialog-body">
        {!preview && !workspace && <>
          <div className="plugin-sources" data-dragging={dragging}
            onDragOver={event => { event.preventDefault(); if (!busy) setDragging(true); }}
            onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
            onDrop={event => { event.preventDefault(); setDragging(false); if (!busy) choose(Array.from(event.dataTransfer.files), false); }}>
            {([
              ["zip", FileArchive, "选择 ZIP", "本地插件压缩包", () => zip.current?.click()],
              ["folder", FolderOpen, "选择文件夹", "包含 plugins.json 的本地目录", () => folder.current?.click()],
              ["workspace", Folders, "从工作区导入", "我的资源中的插件目录", () => {
                lastChoice.current = "workspace"; setWorkspace(true); setError(""); setSource(undefined);
              }],
            ] as const).map(([key, Icon, label, hint, select]) => <button key={key} id={`plugin-source-${key}`}
              disabled={Boolean(busy)} type="button" onClick={select} aria-label={label}>
              <span className="plugin-source-icon"><Icon size={20} /></span>
              <span><strong>{label}</strong><small>{hint}</small></span><ChevronRight size={16} />
            </button>)}
            {dragging && <div className="plugin-drop">松开以预览 ZIP</div>}
            <input ref={zip} hidden type="file" accept=".zip,application/zip" onChange={event => {
              choose(Array.from(event.currentTarget.files ?? []), false); event.currentTarget.value = "";
            }} />
            <input ref={folder} hidden type="file" multiple {...{ webkitdirectory: "" }} onChange={event => {
              choose(Array.from(event.currentTarget.files ?? []), true); event.currentTarget.value = "";
            }} />
          </div>
        </>}
        {!preview && workspace && <form className="plugin-workspace" onSubmit={event => {
            event.preventDefault();
            const value = path.trim();
            if (value) read({ label: value, path: `${PLUGINS_API}/preview-workspace`, options: pluginJson("POST", { path: value }) });
          }}>
            <button type="button" className="text-button" disabled={!!busy} onClick={resetSource}><ArrowLeft size={16} />更换来源</button>
            <label>工作区插件目录<input autoFocus type="text" value={path} maxLength={512} disabled={Boolean(busy)}
              placeholder="例如 plugins/my-plugin" onChange={event => { setPath(event.target.value); setError(""); setSource(undefined); }} /></label>
            <button className="primary" type="submit" disabled={Boolean(busy) || !path.trim()}>预览工作区目录</button>
          </form>}
        {preview && <>
          <h3 tabIndex={-1} ref={previewHeading}><span className="plugin-source-icon"><Package size={20} /></span>{preview.manifest.name}</h3>
          <PluginPreviewContents preview={preview} />
        </>}
        {error && <div role="alert" className="plugin-import-error">
          {source && !preview && !workspace && <strong>{source.label}</strong>}
          <p>{error}</p>
          {!preview && !workspace && source && <button className="text-button" disabled={!!busy} onClick={() => read(source)}>重新预览</button>}
        </div>}
        <p role="status" className={busy ? "plugin-dialog-note" : "sr-only"}>{busy}</p>
      </div>
      {preview && <div className="modal-actions">
          <button className="text-button" type="button" disabled={Boolean(busy)} onClick={resetSource}>更换来源</button>
          {preview.status === "pending" && <>
            <button className="secondary" type="button" disabled={Boolean(busy)} onClick={() => void run(
              "正在导出…", "暂时无法导出 ZIP，请重试。", () => downloadFile(`${pluginPreviewPath(preview.preview_id)}/export`, `${preview.manifest.id}.zip`),
            )}><Download size={16} aria-hidden="true" />导出 ZIP</button>
            {installBlocked && source
              ? <button className="primary" type="button" disabled={Boolean(busy)} onClick={() => read(source)}>重新预览</button>
              : <button className="primary" type="button" disabled={Boolean(busy)} onClick={() => void run(
                "正在安装插件…", "暂时无法安装插件，请重试。", async () => onInstall(await installPlugin(preview)), true,
              )}>确认安装</button>}
          </>}
      </div>}
    </div>
  </Dialog>;
}
