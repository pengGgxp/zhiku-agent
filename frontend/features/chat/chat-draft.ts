import type { ChatAttachment } from "./chat-attachments";
import type { MessageReference } from "../workspace/work-reference";
import type { DraftMention } from "./message-mentions";
import type { MentionReference } from "./document-mention-menu";

export type HeldInput = { id: string; text: string; turn?: string; immediate?: boolean;
  workReference?: MessageReference;
  attachments?: ChatAttachment[]; mentions?: DraftMention[]; error?: string };

export function mergeHeldText(draft: { text: string; mentions: DraftMention[] }, entries: HeldInput[], prepend: boolean) {
  const ordered = prepend ? [...entries, draft] : [draft, ...entries];
  let text = "";
  const mentions: DraftMention[] = [];
  for (const input of ordered) {
    if (!input.text) continue;
    if (text) text += "\n\n";
    const offset = text.length;
    text += input.text;
    mentions.push(...(input.mentions ?? []).map(item => ({ ...item, start: item.start + offset, end: item.end + offset })));
  }
  return { text, mentions };
}

export function prepareTurn(input: string, turnMentionsDraft: DraftMention[]) {
  const query = input.trim();
  const leading = input.length - input.trimStart().length;
  const turnDraftMentions = turnMentionsDraft.map(item => ({ ...item,
    start: item.start - leading, end: item.end - leading }));
  const turnMentions = [...turnDraftMentions].sort((a, b) => a.start - b.start)
    .map(({ start: _start, end: _end, ...item }) => item);
  const turnDocumentMentions = turnMentions.filter((item): item is Extract<MentionReference, { kind: "document" }> => item.kind === "document");
  const turnKnowledgeBaseMentions = turnMentions.filter((item): item is Extract<MentionReference, { kind: "knowledge_base" }> => item.kind === "knowledge_base");
  const turnResourceMentions = turnMentions.filter((item): item is Extract<MentionReference, { kind: "resource" }> => item.kind === "resource");
  return { query, turnDraftMentions, turnDocumentMentions, turnKnowledgeBaseMentions, turnResourceMentions };
}
