import type { ExtensionSelection, MCPConnection } from "../extension-data";
import type { Plugin } from "../plugins/plugin-state";

export type AgentEntry = { key: string; name: string; prompt: string; selection?: ExtensionSelection };
export type HubItem = AgentEntry & {
  kind: "Skill" | "MCP" | "插件";
  description: string;
  href: string;
  action?: string;
  status?: string;
  keywords?: string;
};

const kinds = { skills: "Skill", mcp: "MCP", plugins: "插件" } as const;

export function hubLocation(search: string) {
  const params = new URLSearchParams(search);
  const tab = params.get("tab");
  const kind = tab === "skills" || tab === "mcp" || tab === "plugins" ? kinds[tab] : "全部";
  return { kind, query: params.get("q") ?? "" };
}

export function hubHref(kind: string, query: string, status = "") {
  const params = new URLSearchParams();
  const tab = Object.entries(kinds).find(([, name]) => kind === name)?.[0];
  if (tab) params.set("tab", tab);
  if (query) params.set("q", query);
  if (tab === "mcp" && status) params.set("status", status);
  return params.size ? `/extensions?${params}` : "/extensions";
}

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
