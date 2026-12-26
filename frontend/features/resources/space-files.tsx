import { useEffect, useState } from "react";
import { Trash2 } from "lucide-react";
import { request } from "../../lib/http/api";
import type { ResourceFile } from "./resource-library";
import { bytes } from "./storage-types";

export function SpaceFiles({ busy, remove }: { busy: boolean; remove: (paths: string[]) => Promise<void> }) {
  const [files, setFiles] = useState<ResourceFile[]>([]);
  const [selected, setSelected] = useState(new Set<string>());
  const [offset, setOffset] = useState(0);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError("");
    void request<{ items: ResourceFile[]; has_more: boolean }>(`/resources?limit=100&offset=${offset}`, { signal: controller.signal })
      .then(page => {
        if (controller.signal.aborted) return;
        setFiles(previous => Array.from(new Map([...previous, ...page.items].map(item => [item.path, item])).values())
          .sort((a, b) => b.size_bytes - a.size_bytes));
        setMore(page.has_more);
      })
      .catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "加载失败"); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [offset, retry]);
  const size = files.reduce((sum, item) => selected.has(item.path) ? sum + item.size_bytes : sum, 0);
  return <>
    <div className="resource-space-summary">
      <span>已加载 {files.length} 项 · 按大小排序</span>
      <button className="workspace-command" disabled={busy || !selected.size} onClick={() => void remove([...selected])}>
        <Trash2 size={16}/>删除所选 ({bytes(size)})
      </button>
    </div>
    <div className="resource-space-files">
      {files.map(item => <label key={item.path}>
        <input type="checkbox" disabled={busy} checked={selected.has(item.path)} onChange={event => {
          const next = new Set(selected);
          if (event.target.checked) next.add(item.path); else next.delete(item.path);
          setSelected(next);
        }}/>
        <span>{item.path}</span><span>{bytes(item.size_bytes)}</span>
      </label>)}
      {loading ? <p role="status">加载中…</p> : error ? <p role="alert">{error}<button className="secondary" onClick={() => setRetry(retry + 1)}>重试</button></p>
        : more && <button className="secondary" onClick={() => setOffset(offset + 100)}>加载更多</button>}
    </div>
  </>;
}
