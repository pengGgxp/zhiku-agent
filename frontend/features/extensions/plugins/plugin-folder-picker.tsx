import { useEffect, useRef, useState } from "react";
import { ArrowUp, ChevronRight, File, FileJson, Folder } from "lucide-react";
import { moveSelectionFocus } from "../../../components/ui/selection-list";
import { request } from "../../../lib/http/api";
import { browseEndpoint, mergeByPath } from "../../resources/direct-browse";
import {
  acceptDestinationLevel, destinationCrumbs, destinationParent, destinationTarget,
  initialDestinationLevel, nextDestinationPage, type DestinationEntry, type DestinationPage,
} from "../../resources/resource-destination";

export function PluginFolderPicker({ path, busy, navigate, onBack, onPreview }: {
  path: string; busy: boolean; navigate: (path: string) => void; onBack: () => void; onPreview: () => void;
}) {
  const [level, setLevel] = useState(() => initialDestinationLevel(path));
  const [files, setFiles] = useState<DestinationEntry[]>([]);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const current = useRef<HTMLButtonElement>(null);
  const active = useRef<AbortController | null>(null);

  async function load(start: typeof level) {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setStatus("loading");
    try {
      const next = nextDestinationPage(start);
      if (!next.ok) throw new Error(next.reason);
      const page = await request<DestinationPage>(browseEndpoint(destinationTarget(start.path), next.page), { signal: controller.signal });
      if (controller.signal.aborted) return;
      const result = acceptDestinationLevel(start, page);
      if (!result.ok) throw new Error(result.reason);
      const entries = (page.items ?? []).flatMap(item => item.kind === "file" && item.path && item.name
        ? [{ path: item.path, name: item.name }] : []);
      setFiles(old => start.mode === null ? entries : mergeByPath(old, entries));
      setLevel(result.level);
      setStatus("ready");
    } catch {
      if (!controller.signal.aborted) setStatus("error");
    }
  }

  useEffect(() => {
    current.current?.focus();
    void load(initialDestinationLevel(path));
    return () => active.current?.abort();
  }, [path]);

  const folders = level.rows.filter(row => !/^\.(plugins|skills)$/i.test(row.path));
  const manifest = files.some(file => file.name === "plugins.json");
  return <div className="plugin-picker">
    <nav aria-label="资源目录">
      <button type="button" className="icon-button" disabled={!path || busy} title="返回上级文件夹" aria-label="返回上级文件夹"
        onClick={() => navigate(destinationParent(path))}><ArrowUp size={16} /></button>
      <div>{destinationCrumbs(path).map(crumb => <span key={crumb.path}>
        {crumb.path && <ChevronRight size={14} />}
        <button type="button" disabled={busy} ref={crumb.path === path ? current : undefined}
          aria-current={crumb.path === path ? "location" : undefined} onClick={() => navigate(crumb.path)}>{crumb.name}</button>
      </span>)}</div>
    </nav>
    <div className="plugin-picker-list" role="group" aria-label="文件夹内容" aria-busy={status === "loading"}
      onKeyDown={event => moveSelectionFocus(event, "button:not(:disabled)")}>
      {folders.map(row => <button type="button" key={row.path} disabled={busy} onClick={() => navigate(row.path)}>
        <Folder size={18} /><span>{row.name}</span><ChevronRight size={16} />
      </button>)}
      {files.map(file => <div key={file.path}>{file.name === "plugins.json" ? <FileJson size={18} /> : <File size={18} />}
        <span>{file.name}</span>{file.name === "plugins.json" && <small>插件清单</small>}</div>)}
      {status === "loading" ? <p role="status">正在加载…</p> : status === "error"
        ? <p role="alert">目录加载失败 <button type="button" className="text-button" disabled={busy}
          onClick={() => void load(initialDestinationLevel(path))}>重试</button></p>
        : level.hasMore ? <button type="button" className="text-button" disabled={busy} onClick={() => void load(level)}>加载更多</button>
        : !folders.length && !files.length && <p role="status">此文件夹为空</p>}
    </div>
    {path && !manifest && !level.hasMore && status === "ready" && <p className="plugin-dialog-note">此目录缺少 plugins.json</p>}
    <div className="modal-actions">
      <button className="text-button" type="button" disabled={busy} onClick={onBack}>更换来源</button>
      <button className="primary" type="button" disabled={busy || !path || !manifest} onClick={onPreview}>预览插件</button>
    </div>
  </div>;
}
