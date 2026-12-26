import { Check, ChevronRight, CircleAlert, Copy, FileText, Puzzle, Search } from "lucide-react";
import { CopyButton, CopyButtonIcon } from "@animate-ui/react/primitives/buttons/copy";
import { Motion } from "../../components/ui/motion";
import { Tooltip } from "../../components/ui/tooltip";
import { AnswerFeedback, type Feedback } from "./answer-feedback";
import { MessageFileProvider, MessageFiles } from "./conversation-files";
import { QuestionContent, AnswerContent } from "./message-content";
import type { Message, Citation, Trace } from "./message-types";

type Props = {
  message: Message;
  conversationId: string;
  scope: string;
  highlighted: boolean;
  openCitation: (citation: Citation, messageId: string) => void;
  openTrace: (trace: Trace) => void;
  onFeedback: (value: Feedback | null) => void;
  onCopied: () => void;
};

export function ChatMessage({ message, conversationId, scope, highlighted, openCitation, openTrace, onFeedback, onCopied }: Props) {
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
        <MessageFileProvider key={message.id} scope={scope} events={message.tool_events}>
          <AnswerContent message={message} conversationId={conversationId} openCitation={openCitation} />
          {["failed", "cancelled", "interrupted"].includes(
            message.status,
          ) && (
            <div className="chat-message-error">
              <CircleAlert size={15} />
              <span>{message.error_detail || "已停止生成"}</span>
            </div>
          )}
          {!!message.citations.length && (
            <details className="sources source-disclosure">
              <summary className="activity-toggle">
                <ChevronRight size={14} className="activity-chevron" aria-hidden="true" />
                参考来源<span>{message.citations.length}</span>
              </summary>
              <div className="source-list">
                {message.citations.map((citation, number) => (
                  <Motion.button
                    className="source-chip"
                    key={citation.chunk_id}
                    title={`${citation.knowledge_base_name} · ${citation.filename}`}
                    onClick={() => openCitation(citation, message.id)}
                  >
                    <span>{number + 1}</span>
                    <FileText size={14} />
                    <strong>
                      {citation.knowledge_base_name} · {citation.filename}{citation.content_origin === "ai_assisted" ? " · AI 辅助生成" : ""}
                      {citation.page_number ? ` · 第 ${citation.page_number} 页` : ""}
                    </strong>
                    <ChevronRight size={14} />
                  </Motion.button>
                ))}
              </div>
            </details>
          )}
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
                      onClick={() => openTrace(item)}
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
