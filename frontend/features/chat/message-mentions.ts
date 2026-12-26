import type { MentionReference } from "./document-mention-menu";
import type { Message } from "./message-types";

export type DraftMention = MentionReference & { start: number; end: number };
export type PositionedMention = MentionReference & { start?: number; end?: number };
export function storedMentions(message: Pick<Message, "document_mentions" | "knowledge_base_mentions" | "resource_mentions">): PositionedMention[] {
  return [
    ...(message.knowledge_base_mentions ?? []).map(item => ({ ...item, kind: "knowledge_base" as const })),
    ...(message.document_mentions ?? []).map(item => ({ ...item, kind: "document" as const })),
    ...(message.resource_mentions ?? []).map(item => ({ ...item, kind: "resource" as const })),
  ];
}
export function mentionToken(item: MentionReference) {
  return item.kind === "knowledge_base" ? `@知识库/${item.name}`
    : item.kind === "resource" ? `@资源/${item.path}`
    : `@${item.filename}（${item.knowledge_base_name ?? "知识库"}）`;
}

export function appendReadingQuote(
  draft: { text: string; mentions: DraftMention[] },
  source: Extract<MentionReference, { kind: "document" | "resource" }>,
  selection: string,
) {
  let text = draft.text;
  const mentions = [...draft.mentions];
  if (!mentions.some(item => item.kind === source.kind && item.id === source.id)) {
    if (text && !text.endsWith("\n")) text += "\n";
    const token = mentionToken(source);
    mentions.push({ ...source, start: text.length, end: text.length + token.length });
    text += token;
  }
  if (!text.endsWith("\n")) text += "\n";
  return { text: `${text}> ${selection.replace(/\r\n?|\n/g, "\n> ")}\n`, mentions };
}
function mentionTokens(item: MentionReference) {
  return item.kind !== "document" ? [mentionToken(item)]
    : [...new Set([mentionToken(item), `@${item.filename}`])];
}
export function mentionRanges(text: string, mentions: PositionedMention[]) {
  if (mentions.length && mentions.every(item => item.start !== undefined && item.end !== undefined)) {
    const parts: { text: string; mention?: MentionReference }[] = [];
    let cursor = 0;
    for (const mention of [...mentions].sort((a, b) => a.start! - b.start!)) {
      if (mention.start! > cursor) parts.push({ text: text.slice(cursor, mention.start) });
      parts.push({ text: text.slice(mention.start, mention.end), mention });
      cursor = mention.end!;
    }
    parts.push({ text: text.slice(cursor) });
    return parts;
  }
  const remaining = [...mentions];
  const parts: { text: string; mention?: MentionReference }[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    let found: { index: number; mention: MentionReference; marker: string } | undefined;
    for (const mention of remaining) {
      for (const marker of mentionTokens(mention)) {
        const index = text.indexOf(marker, cursor);
        if (index >= 0 && (!found || index < found.index
            || (index === found.index && marker.length > found.marker.length))) {
          found = { index, mention, marker };
        }
      }
    }
    if (!found) break;
    if (found.index > cursor) parts.push({ text: text.slice(cursor, found.index) });
    parts.push({ text: found.marker, mention: found.mention });
    cursor = found.index + found.marker.length;
    remaining.splice(remaining.indexOf(found.mention), 1);
  }
  if (cursor < text.length || !parts.length) parts.push({ text: text.slice(cursor) });
  return parts;
}
export function pruneMentions(previous: string, text: string, caret: number, mentions: DraftMention[]) {
  if (previous === text) return mentions;
  let start = 0;
  while (start < Math.min(previous.length, text.length, caret) && previous[start] === text[start]) start++;
  let suffix = 0;
  while (suffix < Math.min(previous.length - start, text.length - start)
    && previous[previous.length - suffix - 1] === text[text.length - suffix - 1]) suffix++;
  const oldEnd = previous.length - suffix;
  const shift = text.length - previous.length;
  return mentions.flatMap(mention => {
    if (mention.end <= start) return [mention];
    if (mention.start >= oldEnd) return [{ ...mention, start: mention.start + shift, end: mention.end + shift }];
    return [];
  }).filter(mention => mentionTokens(mention).some(token =>
    text.slice(mention.start, mention.end) === token));
}
