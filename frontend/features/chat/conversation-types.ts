import type { Message } from "./message-types";

export type Conversation = {
  id: string;
  title: string;
  revision: number;
  title_source?: string;
  title_task_status?: string | null;
  pinned_at?: string | null;
  knowledge_bases: { id: string; name: string }[];
  active_request_id: string | null;
  updated_at: string;
  messages: Message[];
  compactions?: { id: string; after_sequence: number; created_at: string }[];
  skill_ids: string[];
  mcp_server_ids: string[];
};
