export type WorkReference = {
  kind: string;
  selection?: Record<string, string>;
  work_id: string;
  task_id?: string;
  version: number;
  segment?: string;
  start?: number;
  end?: number;
};

export type AudioCreation = { kind: "audio_creation"; mode: "文字配音" | "长文朗读" | "多人对白" | "声音设计"; voice_id?: string; draft_id?: string; version?: number };
export type DraftReference = { kind: `${string}_creation`; draft_id: string; version: number; mode?: never; voice_id?: never };
export type MessageReference = WorkReference | AudioCreation | DraftReference;
export type WorkTarget = Pick<WorkReference, "work_id" | "version">;
export type Suggestion = { kind: string; draft_id: string; version: number; text: string };
export type Candidate = { kind: string; work_id: string; task_id: string; version?: number };

export function acceptsSuggestion(target: Omit<Suggestion, "text">, value: Suggestion) {
  return value?.kind === target.kind && value.draft_id === target.draft_id && value.version === target.version &&
    typeof value.text === "string" && !!value.text.trim();
}
export type WorkMention = { reference: MessageReference; label: string };

export function stageWork(account: string, mention: WorkMention, text = "") {
  const token = crypto.randomUUID();
  sessionStorage.setItem(`rag-chat-draft:${account}:assist:${token}`, JSON.stringify({ mention, text }));
  return `/?chat=1&assist=${token}`;
}

export function latestWorkChange(work: { kind: string; id: string } | undefined,
  messages: { tool_events?: { status: string; work_change?: WorkReference }[] }[]) {
  if (!work) return;
  let latest: WorkReference | undefined;
  for (const message of messages) {
    for (const event of message.tool_events ?? []) {
      const ref = event.work_change;
      if (event.status === "completed" && ref?.kind === work.kind && ref.work_id === work.id &&
          ref.version > (latest?.version ?? 0)) latest = ref;
    }
  }
  return latest;
}
