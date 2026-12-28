import type { ChatAttachment } from "./chat-attachments";
import type { MentionDocument, MentionKnowledgeBase, MentionResource } from "./document-mention-menu";
import type { DisplayBlock, ToolEvent } from "./conversation-display";
import type { Feedback } from "./answer-feedback";

export type Citation = {
  content_origin?: string;
  chunk_id: string;
  filename: string;
  text: string;
  char_start: number;
  char_end: number;
  heading_path?: string | null;
  page_number?: number | null;
  source_locations?: { block_type: string }[];
  version_number?: number | null;
  knowledge_base_name: string;
  knowledge_base_id: string;
};
export type Trace = {
  id: string;
  knowledge_base_name: string;
  knowledge_base_id: string;
};
export type WebSource = { source_id: string; type: "web"; title: string; url: string; fetched_at: string; site_name?: string | null; call_ids?: string[] };
export type Message = {
  id: string;
  sequence: number;
  role: "user" | "assistant";
  content: string;
  created_at?: string;
  attachments?: ChatAttachment[];
  document_mentions?: MentionDocument[];
  knowledge_base_mentions?: MentionKnowledgeBase[];
  resource_mentions?: MentionResource[];
  status: string;
  request_id?: string | null;
  citations: Citation[];
  web_sources?: WebSource[];
  traces: Trace[];
  tool_events?: ToolEvent[];
  display_blocks?: DisplayBlock[];
  refused: boolean;
  error_detail?: string | null;
  feedback?: Feedback | null;
  model_id?: string | null;
  model_name?: string | null;
  thinking?: { label: string; option_id: string | null; config_version: number; kind: string } | null;
};
