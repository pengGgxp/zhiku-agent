import { Fragment } from "react";
import { ChevronRight, Globe } from "lucide-react";
import type { Message, Citation } from "./message-types";
import { MessageAttachments } from "./chat-attachments";
import { mentionRanges, storedMentions, type PositionedMention } from "./message-mentions";
import { activityItem, processBlocks, type DisplayBlock } from "./conversation-display";
import { AnswerMarkdown } from "./answer-markdown";
import { ConversationActivity } from "./conversation-activity";
import { ConversationThinking } from "./conversation-thinking";
import { WorkResults } from "../workspace/work-registry";

function questionText(text: string, mentions: PositionedMention[]) {
  if (!text) return null;
  return <p className="chat-question">{mentionRanges(text, mentions).map((part, index) => part.mention
    ? part.mention.kind === "resource"
      ? <a key={index} className="chat-document-mention" title={part.mention.path}
          href={`/resources?file=${encodeURIComponent(part.mention.id)}`} target="_blank" rel="noopener noreferrer">{part.text}</a>
      : <span key={index} className="chat-document-mention"
      title={part.mention.kind === "knowledge_base" ? part.mention.name
        : `${part.mention.filename} · ${part.mention.knowledge_base_name ?? "知识库"}`}>{part.text}</span>
    : <Fragment key={index}>{part.text}</Fragment>)}</p>;
}

export function QuestionContent({ message }: { message: Message }) {
  return (
    <div className="user-message-bubble-group">
      <MessageAttachments items={message.attachments} />
      {message.work_reference && <WorkResults reference={message.work_reference}/>}
      {message.content ? (
        <div className="user-message-bubble">
          {questionText(message.content, storedMentions(message))}
        </div>
      ) : null}
    </div>
  );
}

export function AnswerContent({ message, conversationId, openCitation }: {
  message: Message;
  conversationId: string;
  openCitation: (citation: Citation, messageId: string) => void;
}) {
  return (
    message.display_blocks?.length ? processBlocks(message.display_blocks).map(block => {
      if (block.type === "text") return <AnswerMarkdown key={block.id} message={message} text={block.text} onCitation={(citation) => openCitation(citation, message.id)} />;
      if (block.type === "user") return <div key={block.id} className="turn-steering">
        <span className="answer-label">你</span><MessageAttachments items={block.attachments} />
          {block.work_reference && <WorkResults reference={block.work_reference}/>}
        {questionText(block.text, storedMentions(block))}
      </div>;
      const thinking = (detail: Extract<DisplayBlock, { type: "thinking" }>) =>
        <ConversationThinking key={detail.id} block={detail} conversationId={conversationId}
          messageId={message.id} messageStatus={message.status} />;
      const callIds = new Set(block.blocks.flatMap(detail => detail.type === "activity" ? [detail.call_id] : []));
      const activities = (message.tool_events ?? []).filter(item => callIds.has(item.call_id));
      const firstWebCall = message.tool_events?.find(item => item.name === "web_search" || item.name === "web_fetch");
      const sources = message.web_sources?.filter(source => source.call_ids?.length
        ? source.call_ids.some(id => callIds.has(id)) : !!firstWebCall && callIds.has(firstWebCall.call_id)) ?? [];
      return <ConversationActivity key={block.id} items={activities.map(activityItem)}
        detailRoot={message.request_id ? `/conversations/${conversationId}/requests/${message.request_id}/tools` : undefined}
        finished={message.status !== "streaming" || block.blocks.at(-1)?.id !== message.display_blocks?.at(-1)?.id}
        thinking={block.blocks.some(detail => detail.type === "thinking" && detail.status === "running")}
        steps={block.blocks.map(detail => detail.type === "activity"
          ? { type: "activity", id: detail.call_id }
          : { type: "detail", id: detail.id, content: detail.type === "thinking" ? thinking(detail)
            : <AnswerMarkdown message={message} text={detail.text} onCitation={(citation) => openCitation(citation, message.id)} /> })}>
        {!!sources.length && <div className="source-list activity-sources" aria-label="网页来源">{sources.map(source => <a className="source-chip" key={source.source_id} href={source.url} target="_blank" rel="noopener noreferrer" title={`${source.url} · ${new Date(source.fetched_at).toLocaleString("zh-CN")}`}>
          <Globe size={14} /><strong>{source.title}</strong><ChevronRight size={14} />
        </a>)}</div>}
      </ConversationActivity>;
    }) : <AnswerMarkdown message={message} onCitation={(citation) => openCitation(citation, message.id)} />
  );
}
