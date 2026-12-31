"use client";

import { lazy, Suspense, useEffect, useState } from "react";
import { ArrowUpRight, AudioLines } from "lucide-react";
import { API_URL, request } from "../../lib/http/api";
import { useAuth } from "../auth/session";
import type { ToolEvent } from "../chat/conversation-display";
import { useWorkspaceWork, type WorkspaceWork } from "../workspace/work-surface";

const Editor = lazy(() => import("./script-editor").then(module => ({ default: module.ScriptEditor })));
const Home = lazy(() => import("./audio-home").then(module => ({ default: module.AudioHome })));
export function audioHomeTab(account: string, id: string): WorkspaceWork {
  return { kind: "audio-home", id, title: "声音创作", icon: <AudioLines size={15}/>,
    editor: <Suspense fallback={<p>正在打开…</p>}><Home account={account} tabId={id}/></Suspense> };
}
export function audioWork(account: string, id: string, segment?: string, task?: string): WorkspaceWork {
  return { kind: "audio", id, title: "音频文稿", icon: <AudioLines size={15}/>, editor: <Suspense fallback={<p>正在打开文稿…</p>}>
    <Editor account={account} id={id} initialSegment={segment} initialTask={task}/>
  </Suspense> };
}

type Preview = { terminal: boolean; status: string; download_url?: string; error?: string };

function AudioResult({ id, segment, task }: { id: string; segment?: string; task?: string }) {
  const surface = useWorkspaceWork();
  const { session } = useAuth();
  const [preview, setPreview] = useState<Preview>();
  const [listen, setListen] = useState(false);
  useEffect(() => {
    if (!task || !listen) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const result = await request<Preview>(`/audio/tasks/${encodeURIComponent(task!)}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setPreview(result);
        if (!result.terminal) timer = setTimeout(read, 2500);
      } catch (e) {
        if (!controller.signal.aborted) {
          setPreview({ terminal: true, status: "error", error: (e as Error).message });
          setListen(false);
        }
      }
    }
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [task, listen]);
  return <div className="audio-answer">
    <button type="button" onClick={() => surface?.open(audioWork(session.user.id, id, segment, task))}>
      <AudioLines size={18}/>打开音频作品<ArrowUpRight size={15}/>
    </button>
    {task && !listen && <button type="button" onClick={() => setListen(true)}>查看试听</button>}
    {listen && !preview?.terminal && <span role="status">正在获取音频…</span>}
    {preview?.status === "completed" && preview.download_url &&
      <audio controls preload="none" src={`${API_URL}${preview.download_url}?inline=true`}/>}
    {preview?.terminal && !preview.download_url && <small>{preview.error || "暂无可播放音频"}</small>}
  </div>;
}

export function AudioResults({ events, reference }: { events?: ToolEvent[]; reference?: import("../workspace/work-reference").MessageReference }) {
  const surface = useWorkspaceWork();
  if (!surface || surface.embedded) return null;
  if (reference && "mode" in reference && reference.kind === "audio_creation") return <div className="audio-answer"><small>{reference.mode}{reference.voice_id && " · 已指定声音"}</small></div>;
  const items = new Map<string, { segment?: string; task?: string }>();
  if (reference && "work_id" in reference && reference.kind === "audio") items.set(reference.work_id, { segment: reference.segment, task: reference.task_id });
  for (const event of events ?? []) {
    if (event.status !== "completed") continue;
    const change = event.work_change;
    if (change?.kind === "audio") items.set(change.work_id, { ...items.get(change.work_id), segment: change.segment });
    const task = event.work_candidate?.kind === "audio" ? event.work_candidate : event.audio_task;
    if (task) items.set(task.work_id, { ...items.get(task.work_id), task: task.task_id });
  }
  return Array.from(items, ([id, value]) => <AudioResult key={`${id}:${value.task}`} id={id} {...value}/>);
}
