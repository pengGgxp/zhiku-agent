import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import test from "node:test";

const source = await readFile(new URL("../features/chat/chat-workspace.tsx", import.meta.url), "utf8");
const messageSource = await readFile(new URL("../features/chat/chat-message.tsx", import.meta.url), "utf8");
const stream = await readFile(new URL("../features/chat/message-stream.ts", import.meta.url), "utf8");
const picker = await readFile(new URL("../features/models/request-model-picker.tsx", import.meta.url), "utf8");
// 直接执行组件使用的纯函数，避免另建只供测试使用的平行实现。
const names = ["chatModelOptions", "chatModelSelection", "restoreChatModel", "upsert"];
const functions = names.map(name => {
  const moduleSource = name === "upsert" ? stream : source;
  const match = moduleSource.match(new RegExp(`^(?:export )?(function ${name}\\([^]*?^\\})`, "m"));
  assert.ok(match, `缺少组件实际使用的 ${name}`);
  return match[1];
});
const code = stripTypeScriptTypes(functions.join("\n"));
const helpers = runInNewContext(`${code}\n({${names.join(",")}})`);
const plain = value => JSON.parse(JSON.stringify(value));
const first = "ec69b5ad-d9ae-457a-b4d1-3d199a32b646";
const second = "a14ffb46-290d-425b-b06d-c846e94fffa0";
const directory = { default_model_id: second, models: [
  { id: first, name: "标准对话甲", available: true, capabilities: ["chat", "embedding"] },
  { id: second, name: "标准对话乙", available: true, capabilities: ["chat"] },
  { id: "image-only", name: "标准图片", available: true, capabilities: ["image_generation"] },
] };

test("对话仅从标准目录选择 Chat，历史恢复使用标准模型 ID", () => {
  const options = helpers.chatModelOptions(directory);
  assert.deepEqual(plain(options.models.map(item => item.id)), [first, second]);
  assert.equal(options.default_model_id, second);
  assert.deepEqual(plain(helpers.restoreChatModel(options, [
    { role: "assistant", model_id: first }, { role: "user", model_id: second },
  ], second)), { id: first, unavailable: false });
  assert.deepEqual(plain(helpers.restoreChatModel(options, [{ role: "assistant", model_id: "removed" }], first)),
    { id: second, unavailable: true });
  assert.equal(helpers.restoreChatModel(options, [], first).id, first);
  assert.equal(helpers.restoreChatModel({ ...options, models: [] }, [], first).id, "");
});

test("上下文、发送、压缩共用 model_id，不消费旧供应商或上游别名字段", () => {
  assert.deepEqual(plain(helpers.chatModelSelection(first, 7, "deep")),
    { model_id: first, thinking_config_version: 7, thinking_option_id: "deep" });
  assert.deepEqual(plain(helpers.chatModelSelection(first, 0, "")), { model_id: first, thinking_config_version: 0 });
  assert.equal((source.match(/chatModelSelection\(modelId, thinkingVersion, thinkingId\)/g) ?? []).length, 3);
  assert.match(source, /new URLSearchParams\(Object\.entries\(chatModelSelection/);
  assert.match(source, /listPublicModels\(controller\.signal\)/);
  assert.doesNotMatch(source + messageSource, /\b(?:provider_id|provider_name|site_provider_id|default_provider_id)\b|message\.model\b|modelOptions\??\.providers/);
  assert.doesNotMatch(picker, /\bmodel:\s*string|\bitem\.model\b|\bmodel\.model\b/);
  assert.match(picker, /item\.name\.toLowerCase\(\)/);
  assert.match(messageSource, /message\.model_name &&/);
});

test("流式完成替换保留标准身份及已显示的思考文本，历史可恢复同一模型", () => {
  const previous = { id: "answer", request_id: "request", sequence: 2, role: "assistant", model_id: first,
    model_name: "标准对话甲", display_blocks: [{ id: "thinking", type: "thinking", text: "已显示思考" }] };
  const completed = { ...previous, status: "completed", content: "回答",
    display_blocks: [{ id: "thinking", type: "thinking", text: "", status: "completed" }] };
  const messages = helpers.upsert([previous], completed);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].model_id, first);
  assert.equal(messages[0].model_name, "标准对话甲");
  assert.equal(messages[0].display_blocks[0].text, "已显示思考");
  assert.equal(helpers.restoreChatModel(helpers.chatModelOptions(directory), messages, second).id, first);
  assert.match(source, /if \(name === "message" \|\| name === "done"\)[\s\S]*?messages: upsert\(item\.messages, data as Message\)/);
});

test("提交重试复用标准模型及请求 ID，流重连只续读事件而不再次提交", async t => {
  const previousApiUrl = process.env.NEXT_PUBLIC_API_URL;
  process.env.NEXT_PUBLIC_API_URL = "http://127.0.0.1:18175";
  const previousWindow = globalThis.window;
  const previousFetch = globalThis.fetch;
  globalThis.window = { location: { protocol: "http:" }, dispatchEvent() {} };
  t.after(() => {
    globalThis.window = previousWindow; globalThis.fetch = previousFetch;
    if (previousApiUrl === undefined) delete process.env.NEXT_PUBLIC_API_URL;
    else process.env.NEXT_PUBLIC_API_URL = previousApiUrl;
  });
  const { streamRequest } = await import("../lib/http/api.ts");
  const calls = [];
  const events = [];
  const payload = { request_id: "8cf3f8a4-ce2c-4614-99d4-039a799d7469", query: "你好",
    ...plain(helpers.chatModelSelection(first, 7, "deep")) };
  const answer = { id: "answer", request_id: payload.request_id, role: "assistant", sequence: 2,
    model_id: first, model_name: "标准对话甲", content: "完成" };
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    if (calls.length === 1) throw new TypeError("提交响应中断");
    if (calls.length === 2) return Response.json({ request_id: payload.request_id });
    const completed = calls.length === 4;
    return new Response(`id: ${payload.request_id}:${completed ? 2 : 1}\nevent: ${completed ? "done" : "message"}\ndata: ${JSON.stringify(answer)}\n\n`,
      { headers: { "Content-Type": "text/event-stream" } });
  };
  await streamRequest("/conversations/chat/messages", payload, new AbortController().signal,
    (name, data) => events.push({ name, data }));
  assert.equal(calls.length, 4);
  assert.equal(calls[0].init.body, calls[1].init.body);
  assert.deepEqual(JSON.parse(calls[1].init.body), payload);
  assert.match(calls[2].url, /\/requests\/[^/]+\/events\?after=0$/);
  assert.match(calls[3].url, /\/requests\/[^/]+\/events\?after=1$/);
  assert.equal(calls[3].init.body, undefined);
  assert.equal(events.find(item => item.name === "done").data.model_id, first);
  assert.equal(events.find(item => item.name === "done").data.model_name, "标准对话甲");
});
