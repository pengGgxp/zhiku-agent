"use client";

import { lazy, Suspense, useEffect, type ComponentType } from "react";
import { Image, Film } from "lucide-react";
import { audioHomeTab, audioWork, AudioResults } from "../audio/handoff";
import { useAuth } from "../auth/session";
import type { ToolEvent } from "../chat/conversation-display";
import { DraftSuggestion } from "./draft-assist";
import type { MessageReference, WorkReference } from "./work-reference";
import { useWorkspaceWork, type WorkspaceWork } from "./work-surface";

type Adapter = {
  label: string;
  open: (account: string, id: string, segment?: string, task?: string) => WorkspaceWork;
  home?: (account: string, id: string) => WorkspaceWork;
  Results?: typeof AudioResults;
};

function media(kind: string, label: string, Icon: typeof Image, Editor: ComponentType<{ account: string; workId?: string }>): Adapter {
  function tab(account: string, id: string, home = false) {
    return { keepMounted: true, kind: home ? `${kind}-home` : kind, id, title: label, icon: <Icon size={15}/>,
      editor: <Suspense fallback={<p>正在打开作品…</p>}><Editor account={account} workId={home ? undefined : id}/></Suspense> };
  }
  return { label, open: (account, id) => tab(account, id), home: (account, id) => tab(account, id, true) };
}

const registry = new Map<string, Adapter>([
  ["audio", { label: "音频作品", open: audioWork, home: audioHomeTab, Results: AudioResults }],
  ["image", media("image", "图片作品", Image, lazy(() => import("../images/image-studio").then(m => ({ default: m.ImageStudio }))))],
  ["video", media("video", "视频作品", Film, lazy(() => import("../video/video-studio").then(m => ({ default: m.VideoStudio }))))],
]);

export function restoreWork(account: string, item: { kind: string; id: string }) {
  return item.kind.endsWith("-home") ? registry.get(item.kind.slice(0, -5))?.home?.(account, item.id)
    : registry.get(item.kind)?.open(account, item.id);
}

export function workTab(account: string, ref: WorkReference) {
  return registry.get(ref.kind)?.open(account, ref.work_id, ref.segment, ref.task_id);
}

export function newWork(account: string, kind?: string) {
  const adapter = registry.get(kind?.replace(/-home$/, "") ?? "") ?? registry.values().next().value!;
  return adapter.home!(account, crypto.randomUUID());
}

export function workLabel(ref: MessageReference) {
  return ("mode" in ref && ref.mode) || registry.get(ref.kind.replace(/_creation$/, ""))?.label || "作品";
}

export function candidateOf(event: ToolEvent) {
  return event.work_candidate ?? (event.audio_task && { kind: "audio", ...event.audio_task });
}

export function WorkResults({ reference, events, preceding, text }: {
  reference?: MessageReference; events?: ToolEvent[]; preceding?: MessageReference; text?: string;
}) {
  const surface = useWorkspaceWork();
  const { session } = useAuth();
  useEffect(() => {
    if (!window.BroadcastChannel || !events) return;
    for (const event of events) {
      const change = event.work_change;
      if (event.status !== "completed") continue;
      if (change) {
        const port = new BroadcastChannel(`saved-work:${session.user.id}:${change.kind}:${change.work_id}`);
        port.postMessage(change);
        port.close();
      }
      const draft = event.draft_change;
      if (draft) {
        const port = new BroadcastChannel(`workbench-draft-change:${session.user.id}:${draft.kind}:${draft.draft_id}`);
        port.postMessage(draft);
        port.close();
      }
    }
  }, [events, session.user.id, surface?.embedded]);
  if (!surface || surface.embedded) return null;
  const items = new Map<string, { kind: string; work_id: string }>();
  if (reference && "work_id" in reference) items.set(reference.kind + reference.work_id, reference);
  const suggestions = [];
  for (const event of events ?? []) {
    if (event.status !== "completed") continue;
    const item = event.work_change ?? candidateOf(event);
    if (item) items.set(item.kind + item.work_id, item);
    if (event.draft_suggestion) suggestions.push(event.draft_suggestion);
  }
  if (text && !suggestions.length && preceding && "draft_id" in preceding && preceding.draft_id) {
    suggestions.push({ kind: preceding.kind.replace(/_creation$/, ""), draft_id: preceding.draft_id,
      version: preceding.version ?? 1, text });
  }
  return <>{Array.from(registry, ([key, { Results }]) => Results && <Results key={key} events={events} reference={reference}/>)}
    {reference && reference.kind.endsWith("_creation") && !registry.get(reference.kind.replace(/_creation$/, ""))?.Results &&
      <small>{workLabel(reference)} · 草稿</small>}
    {Array.from(items, ([key, item]) => {
      const adapter = registry.get(item.kind);
      return adapter && !adapter.Results && <div key={key} className="audio-answer"><button type="button"
        onClick={() => surface.open(adapter.open(session.user.id, item.work_id))}>打开{adapter.label}</button></div>;
    })}
    {suggestions.map((item, index) => <DraftSuggestion key={index} value={item}
      label={preceding ? workLabel(preceding) : registry.get(item.kind)?.label ?? "草稿"}/>)}
  </>;
}
