import test from "node:test";
import assert from "node:assert/strict";
import { connectionReady, pluginEntry } from "../../features/extensions/extension-list/hub-state.ts";

const server = { id: "docs", enabled: true, tools: [{ name: "search" }], allowed_tools: ["search"] };
const plugin = {
  status: "installed", manifest: { skills: [], mcp: [{ id: "one" }, { id: "two" }] },
  bindings: { one: { status: "ready", connection_id: "docs" }, two: { status: "pending", connection_id: "calendar" } },
};

test("连接停用或已授权的工具不再存在时不可直接使用", () => {
  assert.equal(connectionReady(server), true);
  assert.equal(connectionReady({ ...server, enabled: false }), false);
  assert.equal(connectionReady({ ...server, allowed_tools: ["old"] }), false);
});

test("插件只带入已就绪且仍可用的连接，不冒充个人 Skill", () => {
  const result = pluginEntry(plugin, [server, { ...server, id: "calendar" }]);
  assert.deepEqual(result.selection, { skill_ids: [], mcp_server_ids: ["docs"] });
  assert.equal(result.action, undefined);
  assert.equal(pluginEntry(plugin, []).action, "去配置");
  assert.equal(pluginEntry({ ...plugin, status: "missing" }, [server]).action, "查看详情");
});

test("包含独立 Skill 的插件无需等待可选连接", () => {
  const item = { ...plugin, manifest: { ...plugin.manifest, skills: [{ path: "guide" }] } };
  assert.equal(pluginEntry(item, []).action, undefined);
});
