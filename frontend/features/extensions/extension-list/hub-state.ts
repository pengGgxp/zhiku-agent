import type { ExtensionSelection, MCPConnection } from "../extension-data";
import type { Plugin } from "../plugins/plugin-state";

export type AgentEntry = { key: string; name: string; prompt: string; selection?: ExtensionSelection };
export type HubItem = AgentEntry & {
  kind: "Skill" | "MCP" | "插件";
  description: string;
  href: string;
  action?: string;
};

export function connectionReady(server: MCPConnection) {
  return server.enabled && server.tools.some(tool => server.allowed_tools.includes(tool.name));
}

// 插件的 Skill 由运行时从插件目录发现，不能将插件编号当作个人 Skill 路径发送。
export function pluginEntry(plugin: Plugin, servers: MCPConnection[]) {
  const ready = new Set(servers.filter(connectionReady).map(server => server.id));
  const ids = new Set<string>();
  for (const tool of plugin.manifest.mcp) {
    const binding = plugin.bindings[tool.id];
    if (binding?.status === "ready" && binding.connection_id && ready.has(binding.connection_id)) {
      ids.add(binding.connection_id);
    }
  }
  const action = plugin.status === "missing" ? "查看详情"
    : !plugin.manifest.skills.length && !ids.size ? "去配置" : undefined;
  return { action, selection: { skill_ids: [], mcp_server_ids: [...ids] } };
}

export function readPins(key: string): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(value) ? value.filter(item => typeof item === "string") : [];
  } catch { return []; }
}
