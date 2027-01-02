import { CandidateStrip, type Focus } from "../workspace/candidate-strip";
import { mediaEndpoint } from "../resources/file-preview-access";
import { useCallback, useEffect, useRef, useState } from "react";
import { API_URL, request } from "../../lib/http/api";
import { message } from "../images/use-studio-task";
import type { ResourceFile } from "../resources/willow/willow-api";

type Model = { model_id: string; name: string; capability: "video_generation" | "video_edit";
  specs?: { seconds: number; size: string; first_frame: boolean; reference_image: boolean }[];
  seconds?: number[]; sizes?: string[]; first_frame?: boolean; reference_image?: boolean };
type Reference = Pick<ResourceFile, "id" | "version" | "revision">;
export type VideoTask = { task_id: string; active: boolean; status: string; summary: string;
  model_name: string; credits: string; settled: boolean; resource?: ResourceFile;
  payload: { prompt: string; model_id: string; seconds?: number; size?: string; video?: Reference;
    first_frame?: Reference; reference_image?: Reference } };
const post = (body: string) => ({ method: "POST", body, headers: { "Content-Type": "application/json" } });
const base = "/video-studio";
export function sizeLabel(size: string) {
  const orientation = (w: number, h: number) => w === h ? "方形" : w > h ? "横屏" : "竖屏";
  const [resolution, width, height] = size.split(":");
  if (width && height) return `${orientation(Number(width), Number(height))} ${resolution}（${width}:${height}）`;
  const [w, h] = size.split("x").map(Number);
  return `${orientation(w, h)} ${w} × ${h}`;
}
export const reference = (file?: ResourceFile) => file && ({ id: file.id, version: file.version, revision: file.revision });

export function useVideoModels(account: string, report: (value: string) => void) {
  const [models, setModels] = useState<Model[]>();
  useEffect(() => {
    let active = true;
    request<{ models: Model[] }>(`${base}/models`).then(r => { if (active) setModels(r.models); })
      .catch(e => { if (active) report(message(e)); });
    return () => { active = false; };
  }, [account, report]);
  return models;
}

export function useVideoTasks(account: string, report: (value: string) => void, workId?: string, taskId?: string, legacy = false) {
  const [items, setItems] = useState<VideoTask[]>([]);
  const [limit, setLimit] = useState(20);
  const [pending, setPending] = useState(false);
  const [revision, setRevision] = useState(0);
  const retry = useRef<{ body: string; id: string } | null>(null);
  const epoch = useRef(0);
  const currentWork = useRef(workId);
  currentWork.current = workId;
  const refresh = useCallback(async () => {
    if (!workId && !legacy) return;
    const seq = ++epoch.current;
    try {
      const { tasks } = await request<{ tasks: VideoTask[] }>(`${base}/tasks?limit=${limit}${workId ? `&work_id=${workId}` : ""}`);
      const id = !workId && new URLSearchParams(location.search).get("task");
      if (id && !tasks.some(t => t.task_id === id)) {
        try { tasks.push(await request<VideoTask>(`${base}/tasks/${encodeURIComponent(id)}`)); }
        catch (e) { if (seq === epoch.current) report(message(e)); }
      }
      if (seq === epoch.current) setItems(tasks);
    } catch (e) { if (seq === epoch.current) report(message(e)); }
  }, [limit, report, workId, taskId, legacy]);
  useEffect(() => {
    setItems([]);
    void refresh();
    window.addEventListener("focus", refresh);
    return () => { ++epoch.current; window.removeEventListener("focus", refresh); };
  }, [refresh, account]);
  const polling = items.some(t => t.active);
  useEffect(() => {
    if (!polling) return;
    const id = setInterval(refresh, 5000);
    return () => clearInterval(id);
  }, [polling, refresh]);
  async function perform(body: string, action?: string) {
    if (pending) return;
    const attempt = epoch.current;
    setPending(true); report("");
    try {
      if (!action && retry.current?.body !== body) retry.current = { body, id: crypto.randomUUID() };
      const task = await request<VideoTask>(`${base}/tasks${action ?? ""}`, action ? { method: "POST" } :
        post(JSON.stringify({ ...JSON.parse(body), request_id: retry.current!.id })));
      if (!action) retry.current = null;
      if (workId !== currentWork.current) return;
      if (attempt !== epoch.current) return void refresh();
      ++epoch.current;
      setItems(current => [task, ...current.filter(t => t.task_id !== task.task_id)]);
    } catch (e) { report(message(e)); setRevision(v => v + 1); }
    finally { setPending(false); }
  }
  return { items, refresh, pending, perform, revision, more: items.length >= limit && limit < 200 ? () => setLimit(limit + 20) : undefined };
}

export function useQuote(body: string, revision: number) {
  const [result, setResult] = useState<{ body: string; revision: number; credits?: string; error?: string }>();
  useEffect(() => {
    if (!body) return;
    let active = true;
    request<{ credits: string }>(`${base}/quote`, post(body)).then(({ credits }) => {
      if (active) setResult({ body, revision, credits });
    }).catch(e => { if (active) setResult({ body, revision, error: message(e) }); });
    return () => { active = false; };
  }, [body, revision]);
  return result?.body === body && result.revision === revision ? result : undefined;
}

export function VideoHistory({ focus, history, disabled, reuse }: { focus: Focus; history: ReturnType<typeof useVideoTasks>;
  disabled: boolean; reuse: (task: VideoTask, edit: boolean) => void }) {
  const [list, setList] = useState(false);
  const [filter, setFilter] = useState("全部");
  const target = useRef<string | null>(null);
  useEffect(() => {
    const id = new URLSearchParams(location.search).get("task");
    const node = id && document.getElementById(`task-${id}`);
    if (node && target.current !== id) { node.scrollIntoView({ block: "nearest" }); target.current = id; }
  }, [history.items]);
  const visible = history.items.filter(t => t.status !== "completed" || t.resource).filter(t =>
    filter === "全部" || (filter === "进行中" ? t.active : !!t.resource));
  const current = visible.find(t => t.resource?.id === focus.selected) ?? visible.find(t => t.resource) ?? visible[0];
  const files = visible.flatMap(t => t.resource ? [t.resource] : []);
  return <div className="video-history">
    <div className="studio-switches">{["全部", "进行中", "已完成"].map(label =>
      <button key={label} aria-pressed={filter === label} onClick={() => setFilter(label)}>{label}{label === "进行中" && ` ${history.items.filter(t => t.active).length}`}</button>)}
      {focus.target && <button onClick={() => setList(!list)}>{list ? "单条查看" : "全部展开"}</button>}</div>
    {(focus.target && !list && current && filter !== "进行中" ? [current] : visible).map(t => {
      const file = t.resource;
      const url = file && `${API_URL}${mediaEndpoint(file.id, file.revision)}/download?revision=${encodeURIComponent(file.revision)}`;
      return <section className="studio-batch" key={t.task_id} id={`task-${t.task_id}`}>
        <div className="studio-batch-head">
          <h3 title={t.payload.prompt}>{t.payload.prompt}</h3>
          <span>{t.model_name} · {t.payload.seconds && t.payload.size ? `${t.payload.seconds} 秒 · ${sizeLabel(t.payload.size)}` : "视频编辑"} · {t.settled ? "" : "预占 "}{Number(t.credits)} 积分</span>
        </div>
        {file && <video controls playsInline crossOrigin="use-credentials" preload="metadata" src={`${url}&preview=true`} aria-label={t.payload.prompt}/>}
        <div className="studio-switches">
          {!file && <span role="status">{t.summary}</span>}
          {t.status === "queued" && <button disabled={disabled} onClick={() => history.perform("", `/${t.task_id}/cancel`)}>取消排队</button>}
          {["save_failed", "paused"].includes(t.status) && <button disabled={disabled} onClick={() => history.perform("", `/${t.task_id}/resume`)}>
            {t.status === "paused" ? "继续查询" : "重试保存"}</button>}
          {t.status !== "uncertain" && <button disabled={disabled} onClick={() => reuse(t, false)}>复用原请求</button>}
          {file && <><button disabled={disabled} onClick={() => reuse(t, true)}>编辑此视频</button>
            <a href={url} download>下载</a>{!file.revision.startsWith("wb:") && <a href={`/resources?path=videos&q=${encodeURIComponent(file.path.split("/").at(-1)!)}`}>查看成果文件</a>}</>}
        </div>
      </section>;
    })}
    {focus.target && !list && <CandidateStrip files={files} focus={focus} video/>}
    {history.more && <button onClick={history.more}>加载更多</button>}
  </div>;
}
