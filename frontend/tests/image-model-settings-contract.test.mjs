import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { loadBindings, transform } from "next/dist/build/swc/index.js";

const filename = "image-model-settings.tsx";
const source = await readFile(new URL(`../features/models/${filename}`, import.meta.url), "utf8");
await loadBindings();
const { code } = await transform(source, {
  filename,
  swcrc: false,
  jsc: { parser: { syntax: "typescript", tsx: true }, transform: { react: { runtime: "automatic" } } },
  module: { type: "commonjs" },
});

const settingsPath = "/site/admin/image-models";
const poolPath = "/site/admin/image-models/options";
const generation = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const editing = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const reference = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function harness(optionsList = []) {
  // 运行真实组件事件处理器，替身只提供 hooks、API 传输和 JSX 树，不模拟业务规则。
  let settings = { version: 1, generate_model_id: null, edit_model_id: null };
  let cursor = 0;
  let effects = [];
  const states = [];
  const calls = [];
  const reloads = [];
  const storage = new Map();
  const queue = [];
  const candidate = (model_id, operation, model_name, unavailable_reason = null) =>
    ({ model_id, operation, model_name, available: !unavailable_reason, unavailable_reason });
  const candidates = [candidate(generation, "generate", "GPT Image 2.5 Flare"), candidate(generation, "generate", "GPT Image 2.5 Flare"),
    candidate(editing, "edit", "标准编辑"), candidate("disabled", "generate", "待配置", "缺少默认规格报价")];
  class ApiError extends Error { constructor(status) { super(`HTTP ${status}`); this.status = status; } }
  const element = (type, props) => ({ type, props });
  const deps = {
    react: {
      useState(initial) { const index = cursor++; if (!(index in states)) states[index] = initial; return [states[index], next => { states[index] = next; }]; },
      useEffect(fn, values) {
        const index = cursor++;
        if (!states[index] || values.some((value, i) => !Object.is(value, states[index][i]))) {
          states[index] = values;
          effects.push(fn);
        }
      },
    },
    "react/jsx-runtime": { jsx: element, jsxs: element, Fragment: Symbol() },
    "lucide-react": {},
    "../../components/ui/tabs": { Root: "tabs", Trigger: "trigger", List: "list", Content: "panel" },
    "./image-model-settings.css": {},
    "../auth/session": { useAuth: () => ({ session: { user: { id: "administrator" } } }) },
    "../../lib/http/api": { ApiError, async request(path, options) {
      const body = options?.body === undefined ? undefined : JSON.parse(options.body);
      calls.push({ path, body, method: options?.method ?? "GET" });
      if (path === poolPath && options?.method === "PUT") {
        assert.equal(body.version, settings.version);
        settings = { ...settings, version: settings.version + 1 };
        optionsList = body.options;
        return { version: settings.version, options: optionsList };
      }
      if (path === settingsPath && options?.method === "PUT") {
        assert.equal(body.version, settings.version);
        settings = { ...settings, ...body, version: settings.version + 1 };
        return settings;
      }
      const reply = queue.shift();
      assert.ok(reply, `unexpected API request: ${path}`);
      if (reply instanceof Error) throw reply;
      return reply;
    } },
    "../admin/admin-ui": { AdminLoad: Symbol(), json: (body, method = "POST") => ({ body: JSON.stringify(body), method }),
      useAdminResource: path => {
        assert.ok([settingsPath, poolPath].includes(path), path);
        return { data: path === settingsPath ? settings : { version: settings.version, candidates, options: optionsList.map(item =>
          ({ ...item, model_name: "标准模型", capabilities: ["image_edit"], image_config: { max_count: 2 } })) },
          reload: async () => { reloads.push(path); }, loading: false, error: "" };
      } },
    "../images/image-task-result": { ImageTaskActivity: Symbol() },
  };
  const exports = {};
  runInNewContext(code, { exports, require: id => { assert.ok(deps[id], id); return deps[id]; }, crypto,
    window: { confirm: () => true }, sessionStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) } });
  const onState = () => {};
  const render = () => {
    let tree;
    do {
      cursor = 0; effects = [];
      tree = exports.ImageModelSettings({ state: onState });
      for (const effect of effects) effect();
    } while (effects.length);
    return tree;
  };
  return { calls, reloads, queue, render, storage, ApiError, setSettings: data => { settings = data; } };
}

function find(node, type) {
  if (Array.isArray(node)) return node.flatMap(child => find(child, type));
  if (!node?.props) return [];
  return [...(node.type === type ? [node] : []), ...find(node.props.children, type)];
}
const choose = (node, value) => node.props.onChange({ target: { value } });
const button = (tree, text) => find(tree, "button").find(node => [node.props.children].flat().includes(text));
const tick = () => new Promise(resolve => setImmediate(resolve));
async function save(h) { find(h.render(), "form")[0].props.onSubmit({ preventDefault() {} }); await tick(); }

test("生成、编辑按标准模型去重并分别保存或清空，不提交未修改槽位", async () => {
  const h = harness();
  let [generate, edit] = find(h.render(), "select");
  assert.deepEqual(find(generate, "option").map(node => node.props.value), ["", generation]);
  assert.deepEqual(find(edit, "option").map(node => node.props.value), ["", editing]);
  assert.equal(find(generate, "option")[1].props.children, "GPT Image 2.5 Flare");
  choose(generate, generation);
  await save(h);
  [, edit] = find(h.render(), "select");
  choose(edit, editing);
  await save(h);
  [generate] = find(h.render(), "select");
  choose(generate, "");
  await save(h);
  assert.deepEqual(h.calls, [
    { path: settingsPath, method: "PUT", body: { version: 1, generate_model_id: generation } },
    { path: settingsPath, method: "PUT", body: { version: 2, edit_model_id: editing } },
    { path: settingsPath, method: "PUT", body: { version: 3, generate_model_id: null } },
  ]);
  [generate, edit] = find(h.render(), "select");
  assert.equal(generate.props.value, "");
  assert.equal(edit.props.value, editing);
});

test("模型池整池 PUT 只改删对应操作与模型，过滤只读字段，并与默认设置共用版本", async () => {
  const first = { operation: "edit", model_id: generation, description: "保留说明", sort_order: 7,
    enabled: true, agent_selectable: true, user_selectable: false };
  const second = { ...first, model_id: editing, sort_order: 12 };
  const added = { ...first, operation: "generate", sort_order: 0, description: "海报", user_selectable: true };
  const h = harness([first, second]);
  const rows = () => find(h.render(), "div").filter(node => node.props.className === "image-model-pool-row");
  const add = () => find(h.render(), "form")[1];
  assert.equal(rows().length, 0);
  button(h.render(), "添加模型").props.onClick();
  const choices = find(add(), "option");
  assert.deepEqual(choices.map(item => item.props.value), ["", generation, "disabled"]);
  assert.equal(choices[1].props.disabled, false);
  assert.equal(choices[2].props.disabled, true);
  assert.match(choices[2].props.children, /缺少默认规格报价/);
  choose(find(add(), "select")[0], "disabled");
  add().props.onSubmit({ preventDefault() {} }); await tick();
  assert.equal(h.calls.length, 0);
  choose(find(add(), "select")[0], generation);
  choose(find(add(), "input")[0], " 海报 ");
  assert.equal(find(h.render(), "fieldset")[0].props.disabled, true);
  add().props.onSubmit({ preventDefault() {} }); await tick();
  const put = (version, options) => ({ path: poolPath, method: "PUT", body: { version, options } });
  assert.deepEqual(h.calls[0], put(1, [first, second, added]));
  assert.equal(rows().length, 1);
  button(h.render(), "添加模型").props.onClick();
  assert.deepEqual(find(add(), "option").map(item => item.props.value), ["", "disabled"]);
  button(add(), "取消").props.onClick();
  find(h.render(), "tabs")[0].props.onValueChange("edit");
  assert.equal(rows().length, 2);
  find(rows()[0], "input")[1].props.onChange({ target: { checked: false } }); await tick();
  assert.deepEqual(h.calls[1], put(2, [{ ...first, agent_selectable: false }, second, added]));
  button(rows()[0], "移除").props.onClick(); await tick();
  assert.deepEqual(h.calls[2], put(3, [second, added]));
  choose(find(h.render(), "select")[0], generation);
  assert.equal(find(rows()[0], "input")[0].props.disabled, true);
  button(rows()[0], "移除").props.onClick();
  await save(h);
  assert.deepEqual(h.calls[3], { path: settingsPath, method: "PUT", body: { version: 4, generate_model_id: generation } });
  find(h.render(), "tabs")[0].props.onValueChange("generate");
  assert.equal(button(rows()[0], "移除").props.disabled, true);
  assert.equal(find(rows()[0], "input")[0].props.disabled, true);
  assert.deepEqual(h.reloads, Array(4).fill([settingsPath, poolPath]).flat());
  button(rows()[0], "编辑").props.onClick();
  choose(find(add(), "input")[0], "海报排版");
  add().props.onSubmit({ preventDefault() {} }); await tick();
  assert.deepEqual(h.calls[4], put(5, [second, { ...added, description: "海报排版" }]));
});

test("生成与编辑先读报价，明确确认后才提交默认路由；重试先查原请求", async () => {
  const h = harness();
  h.setSettings({ version: 1, generate_model_id: generation, edit_model_id: editing });
  choose(find(h.render(), "input")[0], "描述");
  const generationInput = { operation: "generate", prompt: "描述" };
  h.queue.push({ model_id: generation, model_name: "标准生成", credits_per_image: "0" });
  button(h.render(), "测试当前默认模型").props.onClick();
  await tick();
  assert.deepEqual(h.calls, [{ path: `${settingsPath}/test-quote`, method: "POST", body: generationInput }]);
  assert.match(String(find(h.render(), "span").find(node => String(node.props.children).includes("积分/张")).props.children.join("")), /标准生成，按 0 积分/);
  h.queue.push(new h.ApiError(503));
  button(h.render(), "确认付费测试").props.onClick();
  await tick();
  const { idempotency_key } = h.calls[1].body;
  assert.deepEqual(h.calls[1], { path: "/image-tasks", method: "POST", body: { ...generationInput, idempotency_key } });
  h.queue.push({ task_id: "generated", status: "completed", terminal: true });
  button(h.render(), "测试当前默认模型").props.onClick();
  await tick();
  assert.equal(h.calls[2].path, `/image-tasks/by-request/${idempotency_key}`);
  assert.equal(h.calls.length, 3);

  const operation = find(h.render(), "select")[2];
  choose(operation, "edit");
  assert.equal(button(h.render(), "测试当前默认模型").props.disabled, true);
  choose(find(h.render(), "input")[1], reference);
  choose(find(h.render(), "input")[2], "2");
  const editInput = { operation: "edit", prompt: "描述", references: [{ id: reference, version: 2 }] };
  h.queue.push({ model_id: editing, model_name: "标准编辑", credits_per_image: "13.125" });
  button(h.render(), "测试当前默认模型").props.onClick();
  await tick();
  assert.deepEqual(h.calls[3], { path: `${settingsPath}/test-quote`, method: "POST", body: editInput });
  h.queue.push(new h.ApiError(503));
  button(h.render(), "确认付费测试").props.onClick();
  await tick();
  const editKey = h.calls[4].body.idempotency_key;
  const editSubmission = { path: "/image-tasks", method: "POST", body: { ...editInput, idempotency_key: editKey } };
  assert.deepEqual(h.calls[4], editSubmission);
  assert.notEqual(editKey, idempotency_key);
  h.queue.push(new h.ApiError(404), { model_id: editing, model_name: "标准编辑", credits_per_image: "13.125" });
  button(h.render(), "测试当前默认模型").props.onClick();
  await tick();
  assert.equal(h.calls[5].path, `/image-tasks/by-request/${editKey}`);
  assert.deepEqual(h.calls[6], h.calls[3]);
  h.queue.push({ task_id: "edited", status: "queued", terminal: false });
  button(h.render(), "确认付费测试").props.onClick();
  await tick();
  assert.deepEqual(h.calls[7], editSubmission);
});
