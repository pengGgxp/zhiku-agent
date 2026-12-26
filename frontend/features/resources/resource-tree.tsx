import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Folder } from "lucide-react";
import { request } from "../../lib/http/api";
import { initialDestinationLevel, loadDestinationLevel, type DestinationPage } from "./resource-destination";

type Props = { path: string; current: string; navigate: (path: string) => void; refresh: number };

export function ResourceTree({ path, current, navigate, refresh }: Props) {
  const [level, setLevel] = useState(() => initialDestinationLevel(path));
  const [expanded, setExpanded] = useState(() => new Set<string>());
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const active = useRef<AbortController | null>(null);
  async function load(start: typeof level) {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setStatus("loading");
    try {
      const next = await loadDestinationLevel(start, (url, signal) => request<DestinationPage>(url, { signal }), controller.signal);
      if (!controller.signal.aborted) { setLevel(next); setStatus("ready"); }
    } catch {
      if (!controller.signal.aborted) setStatus("error");
    }
  }
  useEffect(() => {
    void load(initialDestinationLevel(path));
    return () => active.current?.abort();
  }, [path, refresh]);
  useEffect(() => {
    if (!current || current === path || (path && !current.startsWith(`${path}/`))) return;
    const child = current.split("/").slice(0, path ? path.split("/").length + 1 : 1).join("/");
    setExpanded(old => new Set(old).add(child));
  }, [current, path]);
  return <ul>
    {!path && <li><button aria-current={!current ? "location" : undefined} onClick={() => navigate("")}><Folder size={16}/>我的资源</button></li>}
    {level.rows.map(row => {
      const open = expanded.has(row.path);
      return <li key={row.path}>
        <div>
          <button aria-label={`${open ? "收起" : "展开"} ${row.name}`} aria-expanded={open} onClick={() => {
            const next = new Set(expanded);
            if (open) next.delete(row.path); else next.add(row.path);
            setExpanded(next);
          }}>{open ? <ChevronDown size={14}/> : <ChevronRight size={14}/>}</button>
          <button title={row.path} aria-current={current === row.path ? "location" : undefined}
            onClick={() => navigate(row.path)}><Folder size={16}/><span>{row.name}</span></button>
        </div>
        {open && <ResourceTree path={row.path} current={current} navigate={navigate} refresh={refresh}/>}
      </li>;
    })}
    {status === "loading" ? <li role="status">加载中…</li> : status === "error" || level.hasMore
      ? <li><button onClick={() => void load(level)}>{status === "error" ? "重试" : "加载更多"}</button></li>
      : path && !level.rows.length ? <li>无子目录</li> : null}
  </ul>;
}
