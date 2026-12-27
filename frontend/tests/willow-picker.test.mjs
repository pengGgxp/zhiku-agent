// 我的资源页面和聊天选择弹窗共用 ResourceLibrary；这里锁定选择模式边界。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const library = readFileSync(new URL("../features/resources/resource-library.tsx", import.meta.url), "utf8");
const attachments = readFileSync(new URL("../features/chat/chat-attachments.tsx", import.meta.url), "utf8");
const workspace = readFileSync(new URL("../features/chat/chat-workspace.tsx", import.meta.url), "utf8");
const page = readFileSync(new URL("../app/resources/page.tsx", import.meta.url), "utf8");
const redirect = readFileSync(new URL("../app/resource-willow/route.ts", import.meta.url), "utf8");

function block(start, endMarker = "\n}", source = library) {
  const index = source.indexOf(start);
  assert.ok(index >= 0, `找不到 ${start}`);
  const end = source.indexOf(endMarker, index);
  assert.ok(end > index, `${start} 的定义不完整`);
  return source.slice(index, end + endMarker.length);
}

test("聊天选择弹窗和独立资源页挂载同一个 ResourceLibrary", () => {
  assert.match(attachments, /import \{ ResourceLibrary, type ResourceFile \} from "\.\.\/resources\/resource-library"/);
  assert.match(attachments, /<ResourceLibrary select=\{async item => \{ select\(item\); setLibrary\(false\); \}\} \/>/,
    "选中资源后交给聊天并关闭选择弹窗");
  assert.match(page, /<ResourceLibrary \/>/, "独立资源页仍处于管理模式");
  assert.doesNotMatch(attachments, /WillowExplorer|@svar-ui\/react-filemanager/,
    "聊天弹窗不再挂载旧浏览器或其样式");
});

test("选择模式保留目录浏览、搜索和列表/网格切换", () => {
  assert.match(library, /export function ResourceLibrary\(\{ select \}/);
  assert.match(library, /const grid = view === "grid"/, "选择模式与资源页共用列表/网格布局状态");
  assert.match(library, /<div className="resource-view-switch" role="group" aria-label="浏览方式">/,
    "选择模式可切换网格和列表");
  assert.match(library, /\{search\}\{sourceFilter\}/, "选择模式保留搜索和来源筛选");
  assert.match(library, /if \(item\.kind === "directory"\) \{ navigateTo\(item\.path\); return; \}/,
    "目录通过共用导航逻辑打开");
  assert.match(library, /select && <div className="workspace-address-bar resource-picker-address">/,
    "选择模式保留返回上级和面包屑导航");
  assert.match(library, /aria-label="当前路径"/, "选择模式路径可以读出并逐级返回");
  assert.match(library, /\(select \|\| query \|\| source\) && <div className="resource-browser-summary"/,
    "选择模式显示真实筛选状态和数量");
});

test("选择前为直列资源登记 ID；管理操作只在独立资源页显示", () => {
  const open = block("async function open(item: Item)");
  assert.match(open, /if \(select\)[\s\S]*await select\(await ensureLinked\(item\)\)/,
    "选择回调拿到已登记资源");
  assert.match(library, /const value = await linkResourceByPath\(item\.path\)/);
  assert.match(library, /\{!select && <>\s*<div className="workspace-file-commands">/,
    "新建和上传只出现在管理页");
  assert.match(library, /\{!select && \(selectionMode \|\| selected\.size > 0\) && <div className="resource-selection-bar"/,
    "移动、复制和批量管理操作不出现在选择弹窗");
});

test("聊天仍插入资源引用并以 resource_ids 发送", () => {
  assert.match(workspace, /select=\{[^}]+}.*insertReference\(\{\s*kind: "resource"/);
  assert.match(workspace, /resource_ids: turnResourceMentions\.map\(item => item\.id\)/);
});

test("旧的 /resource-willow 保留路径并 307 到 /resources，查询串原样带过去", () => {
  assert.match(redirect, /export function GET\(request: Request\)/);
  assert.match(redirect, /status: 307/);
  assert.match(redirect, /Location: `\/resources\$\{search\}`/);
  assert.doesNotMatch(redirect, /new URL\(`\/resources/);
  assert.doesNotMatch(redirect, /<WillowExplorer|WorkspaceShell/);
});
