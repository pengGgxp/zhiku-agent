import { Check, ChevronRight, CircleAlert, Copy, GitBranch, Puzzle, Search } from "lucide-react";
import { CopyButton, CopyButtonIcon } from "@animate-ui/react/primitives/buttons/copy";
import { Motion } from "../../components/ui/motion";
import { Tooltip } from "../../components/ui/tooltip";
import { AnswerFeedback, type Feedback } from "./answer-feedback";
import { MessageFileProvider, MessageFiles } from "./conversation-files";
import { AudioResults } from "../audio/handoff";
import { VoiceSuggestion } from "../audio/voice-assist";
import { QuestionContent, AnswerContent } from "./message-content";
import type { Message } from "./message-types";
import type { useConversationInspector } from "./conversation-inspector";

type Props = {
  precedingReference?: Message["work_reference"];
  message: Message;
  conversationId: string;
  actions: ReturnType<typeof useConversationInspector>["actions"];
  highlighted: boolean;
  onFeedback: (value: Feedback | null) => void;
  onCopied: () => void;
  onBranch: () => void;
  branching: boolean;
};

export function ChatMessage({ message, precedingReference, conversationId, highlighted, actions, onFeedback, onCopied, onBranch, branching }: Props) {
  const count = message.citations.length + (message.web_sources?.length ?? 0);
  const activeChunk = actions.activeCitation?.messageId === message.id ? actions.activeCitation.chunk : undefined;
  return (
    <Motion.article
      id={`chat-message-${message.id}`}
      className={`chat-message ${message.role}${highlighted ? " message-search-target" : ""}`}
      aria-label={message.role === "user" ? "你的问题" : "有谱回答"}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
    >
      {message.refused && <span className="answer-label refused">证据不足</span>}
      {message.role === "user" ? (
        <QuestionContent message={message} />
      ) : (
        <MessageFileProvider key={message.id} open={actions.openFile} activeChunk={activeChunk} events={message.tool_events}>
          <AnswerContent message={message} conversationId={conversationId} openCitation={actions.openCitation} />
          <AudioResults events={message.tool_events}/>
          {message.status === "completed" && !message.refused && message.content.trim() &&
            precedingReference?.kind === "audio_creation" && precedingReference.mode === "声音设计" && precedingReference.draft_id &&
            <VoiceSuggestion id={precedingReference.draft_id} text={message.content}/>}
          {["failed", "cancelled", "interrupted"].includes(
            message.status,
          ) && (
            <div className="chat-message-error">
              <CircleAlert size={15} />
              <span>{message.error_detail || "已停止生成"}</span>
            </div>
          )}
          {count > 0 && <button type="button" className="activity-toggle sources" onClick={() => actions.openSources(message.id)}>
            {count} 个来源<ChevronRight size={14} aria-hidden="true" />
          </button>}
          {message.status !== "streaming" && <MessageFiles />}
          {message.status !== "streaming" && (
            <div className="answer-actions">
              {message.content && (
                <Tooltip content="复制回答">
                  <CopyButton
                    content={message.content}
                    className="icon-button"
                    title="复制回答"
                    aria-label="复制回答"
                    onCopiedChange={(copied) => { if (copied) onCopied(); }}
                  >
                    <CopyButtonIcon
                      icon={<Copy size={15} />}
                      copiedIcon={<Check size={15} color="var(--success)" />}
                    />
                  </CopyButton>
                </Tooltip>
              )}
              {message.status === "completed" && (
                <Tooltip content="从这里新建对话">
                  <button type="button" className="icon-button" aria-label="从这里新建对话"
                    disabled={branching} onClick={onBranch}><GitBranch size={15} /></button>
                </Tooltip>
              )}
              {message.status === "completed" && (
                <AnswerFeedback
                  messageId={message.id}
                  value={message.feedback}
                  onChange={onFeedback}
                />
              )}
              {(!!message.model_name || !!message.thinking || !!message.traces.length || !!message.tool_events?.length) && (
                <details className="answer-details">
                  <summary>回答详情</summary>
                  <dl className="conversation-detail-metadata">
                    {message.model_name && <div><dt>模型</dt><dd>{message.model_name}</dd></div>}
                    {message.thinking && <div><dt>思考模式</dt><dd>{message.thinking.label}</dd></div>}
                  </dl>
                  {!message.display_blocks?.length && message.tool_events?.map((item, toolIndex) => (
                    <Motion.div
                      key={item.call_id}
                      className="tool-event"
                      initial={{ opacity: 0, x: -5 }}
                      animate={{ opacity: 1, x: 0 }}
                      transition={{ delay: Math.min(toolIndex, 4) * 0.04 }}
                    >
                      {item.kind === "skill" ? <Puzzle size={13} /> : <Search size={13} />}
                      <strong>{item.label}</strong>
                      <span className="tool-status">{item.status === "completed" ? "已完成" : item.status === "error" ? "失败" : "未完成"}</span>
                    </Motion.div>
                  ))}
                  {message.traces.map((item) => (
                    <button
                      key={item.id}
                      className="text-button"
                      onClick={() => actions.openTrace(item, message.id)}
                    >
                      <Search size={13} />
                      {item.knowledge_base_name} · 检索记录
                    </button>
                  ))}
                </details>
              )}
            </div>
          )}
        </MessageFileProvider>
      )}
    </Motion.article>
  );
}
