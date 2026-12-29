export type WorkReference = {
  kind: "audio";
  work_id: string;
  version: number;
  segment?: string;
  start?: number;
  end?: number;
};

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
