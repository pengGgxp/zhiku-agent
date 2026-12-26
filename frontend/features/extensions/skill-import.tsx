"use client";
import Link from "next/link";
import "./extensions.css";
import "./plugins/plugins.css";
import { Dialog } from "../../components/ui/dialog";
import "../resources/resource-library.css";
import { useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import { Check, ChevronRight, FolderUp, Loader2, Upload, X } from "lucide-react";
import { request } from "../../lib/http/api";
import { useAuth } from "../auth/session";
import { ResourceNotice } from "../resources/resource-notice";
import { ResourcePreview } from "../resources/resource-preview";
import type { ResourceFile } from "../resources/resource-library";
import { useExtensionResource } from "./extension-data";
import { skillUploadError } from "./skill-upload";
import { uploadSkillPackage, zipSkillFolder, type SkillPackagePreview } from "./skill-package-upload";
import { SkillPackagePicker } from "./skill-package-picker";

export function SkillImport({ id, onClose }: { id?: string; onClose?: (imported: boolean) => void }) {
  const { session } = useAuth();
  const input = useRef<HTMLInputElement>(null), folder = useRef<HTMLInputElement>(null);
  const [operation, setOperation] = useState<"upload" | "import" | null>(null), [error, setError] = useState("");
  const busy = operation !== null;
  const [items, setItems] = useState<ResourceFile[]>([]);
  const [directory, setDirectory] = useState("");
  const [preview, setPreview] = useState<ResourceFile | null>(null);
  const [packages, setPackages] = useState<SkillPackagePreview[]>([]);
  const [uploadId, setUploadId] = useState("");
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [selected, setSelected] = useState<number[]>([]);
  const [activePackage, setActivePackage] = useState(0);
  const resource = useExtensionResource<ResourceFile>(id ? `/agent/skills/${id}` : null);
  const canWrite = true;
  async function upload(files: File[], isFolder: boolean) {
    if (!files.length || busy) return;
    const error = skillUploadError(files, isFolder);
    if (error) { setError(error); return; }
    setOperation("upload"); setError(""); setItems([]); setDirectory(""); setProgress(null);
    try {
      const file = isFolder ? await zipSkillFolder(files) : files[0];
      const result = await uploadSkillPackage(file, "agent", (done, total) => setProgress({ done, total }));
      if (!result.items.length) {
        await request(`/agent/skills/uploads/${result.uploadId}`, { method: "DELETE" }).catch(() => undefined);
        throw new Error("没有识别到 SKILL.md");
      }
      setPackages(result.items); setUploadId(result.uploadId);
      setSelected(result.items.map(item => item.id)); setActivePackage(result.items[0]?.id ?? 0);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "导入失败，请重试"); }
    finally { setOperation(null); setProgress(null); }
  }
  async function confirmImport() {
    if (!uploadId || !selected.length || busy) return;
    setOperation("import"); setError("");
    try {
      const result = await request<{ items: { items: ResourceFile[]; directory: string }[] }>(
        `/agent/skills/uploads/${uploadId}/import`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items: selected }) },
      );
      const imported = result.items.flatMap(item => item.items);
      setItems(imported); setDirectory(result.items[0]?.directory ?? "");
      setPackages([]); setUploadId(""); setSelected([]);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "导入失败，请重试"); }
    finally { setOperation(null); }
  }
  async function discardPreview() {
    if (uploadId) await request(`/agent/skills/uploads/${uploadId}`, { method: "DELETE" }).catch(() => undefined);
    setPackages([]); setUploadId(""); setSelected([]);
  }
  const currentPackage = packages.find(item => item.id === activePackage);
  const liveStatus = operation === "upload"
    ? progress ? `正在上传 Skill 包，已完成 ${progress.done}/${progress.total} 个分片。` : "正在上传并识别 Skill 包。"
    : operation === "import" ? "正在导入所选 Skill。"
    : packages.length ? `已识别 ${packages.length} 个 Skill，请选择要导入的项目。`
    : items.length ? `已导入 ${items.length} 个资源文件。` : "";
  const content = <section className="extension-section skill-import" aria-label="导入 Skill" aria-busy={busy}>
    <ResourceNotice />
    <span className="sr-only" role="status" aria-live="polite">{liveStatus}</span>
    {canWrite && !uploadId && !items.length && <div className="plugin-sources">
      <input ref={input} hidden type="file" accept=".md,.zip" onChange={event => { void upload(Array.from(event.target.files ?? []), false); event.target.value = ""; }} />
      <input ref={folder} hidden type="file" multiple {...{ webkitdirectory: "" }} onChange={event => { void upload(Array.from(event.target.files ?? []), true); event.target.value = ""; }} />
      <button type="button" id="skill-file" disabled={busy} onClick={() => input.current?.click()}>
        <span className="plugin-source-icon"><Upload size={20} /></span><span><strong>{busy ? "正在上传并识别" : "选择 Skill 包"}</strong><small>SKILL.md 或 ZIP 压缩包</small></span><ChevronRight size={16} />
      </button>
      <button type="button" disabled={busy} onClick={() => folder.current?.click()}>
        <span className="plugin-source-icon"><FolderUp size={20} /></span><span><strong>选择文件夹</strong><small>包含 SKILL.md 的本地目录</small></span><ChevronRight size={16} />
      </button>
      {operation === "upload" && progress && <span className="extension-upload-progress" aria-hidden="true">已上传 {progress.done}/{progress.total} 个分片</span>}
    </div>}
    {!!packages.length && <section className="skill-package-review" aria-label="识别到的 Skill" aria-busy={busy}>
      <header><strong>识别到 {packages.length} 个 Skill</strong><span>选择要导入的项目并查看正文</span></header>
      <div className="skill-package-review-body">
        <SkillPackagePicker packages={packages} selected={selected} activePackage={activePackage}
          onSelectedChange={setSelected} onActivePackageChange={setActivePackage} />
        {currentPackage && <article>
          <h3>{currentPackage.name}</h3>
          <p>{currentPackage.description}</p>
          <div className="skill-package-markdown"><ReactMarkdown skipHtml>{currentPackage.markdown}</ReactMarkdown></div>
          {!!currentPackage.resources.length && <details><summary>附属文件 · {currentPackage.resources.length}</summary>
            <ul>{currentPackage.resources.map(file => <li key={file.path}>{file.path}</li>)}</ul>
          </details>}
        </article>}
      </div>
      <footer><button type="button" className="secondary" disabled={busy} onClick={() => void discardPreview()}><X size={15} />取消</button>
        <button type="button" className="primary" disabled={busy || !selected.length} onClick={() => void confirmImport()}>
          {operation === "import" ? <Loader2 size={15} className="spin" /> : <Check size={15} />}
          {operation === "import" ? "正在导入" : `导入所选 ${selected.length} 个 Skill`}
        </button></footer>
    </section>}
    {(error || resource.error) && <p className="extension-error" role="alert">{error || resource.error}</p>}
    {resource.error && <button type="button" className="secondary" onClick={() => void resource.reload()}>重试</button>}
    {resource.data && <button type="button" className="text-button" data-resource-id={resource.data.id} onClick={() => setPreview(resource.data!)}>{resource.data.path}</button>}
    {!!items.length && <><p>已导入 {items.length} 个资源文件</p>
      <ul>{items.map(item => <li key={item.id}><button type="button" className="text-button" data-resource-id={item.id} onClick={() => setPreview(item)}>{item.path}</button></li>)}</ul></>}
    {(items.length > 0 || !onClose) && <Link href={`/resources${directory ? `?path=${encodeURIComponent(directory)}` : ""}`}>在我的资源中查看</Link>}
    {!!items.length && <button className="primary" onClick={() => onClose ? onClose(true) : setItems([])}>{onClose ? "完成" : "继续导入"}</button>}
    {preview && <ResourcePreview item={preview} scope={session.user.id} onClose={() => setPreview(null)}
      restoreFocusSelector={`[data-resource-id="${preview.id}"]`} />}
  </section>;
  if (!onClose) return content;
  return <Dialog title="导入 Skill" wide={!!packages.length} busy={busy} initialFocusSelector="#skill-file"
    restoreFocusSelector="#hub-manage" onClose={() => {
      if (uploadId) void discardPreview();
      onClose(items.length > 0);
    }}>{content}</Dialog>;
}
