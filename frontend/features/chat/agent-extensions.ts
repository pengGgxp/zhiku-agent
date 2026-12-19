import type { ExtensionSelection } from "../../app/extensions/extension-data";

export type DraftExtensionSelection = { scope: string; selected: ExtensionSelection };

export const noExtensions: ExtensionSelection = { skill_ids: [], mcp_server_ids: [] };

/** 对话扩展以服务端回读为准；没有对话时才读取对应草稿的显式选择。 */
export function resolveAgentExtensions(
  conversation: Partial<ExtensionSelection> | null,
  draftChoice: DraftExtensionSelection | null,
  scope: string,
  toolsFit: boolean,
) {
  const draft = draftChoice?.scope === scope ? draftChoice.selected : null;
  const selected = conversation ? { skill_ids: conversation.skill_ids ?? [], mcp_server_ids: conversation.mcp_server_ids ?? [] }
    : draft ?? (toolsFit ? null : noExtensions);
  return { draft, selected };
}
