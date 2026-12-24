import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { loadBindings, transform } from "next/dist/build/swc/index.js";

const filename = "image-model-settings.tsx";
const source = await readFile(new URL(`../features/models/${filename}`, import.meta.url), "utf8");
test("image settings load their own responsive layout without the billing page", async () => {
  assert.match(source, /import ["']\.\/image-model-settings\.css["']/);
  const css = await readFile(new URL("../features/models/image-model-settings.css", import.meta.url), "utf8");
  assert.match(css, /\.image-model-settings \.provider-form-grid\s*\{[^}]*display: grid/);
  assert.match(css, /@container[^{]*\{\s*\.image-model-pool-row\s*\{[^}]*flex-wrap: wrap/);
});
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

function harness(options = []) {
  // 运行真实组件事件处理器，替身只提供 hooks、API 传输和 JSX 树，不模拟业务规则。
  let settings = { version: 1, generate_model_id: null, edit_model_id: null };
  let cursor = 0;
  let effects = [];
  const states = [];
  const calls = [];
  const storage = new Map();
  const queue = [];
  const mapping = (id, model_id, op, available = true) => ({ id, model_id, model_name: op === "generate" ? "标准生成" : "标准编辑",
    connection_name: "private-provider", available, effective_capabilities: [op === "generate" ? "image_generation" : "image_edit"],
    image_config: {}, image_operations: [op] });
  const mappings = [mapping("internal-1", generation, "generate"), mapping("internal-2", generation, "generate"),
    mapping("internal-3", editing, "edit"), mapping("internal-disabled", "disabled", "generate", false)];
  class ApiError extends Error { constructor(status) { super(`HTTP ${status}`); this.status = status; } }
  const element = (type, props) => ({ type, props });
  const deps = {
    "./image-model-settings.css": {},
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
    "../auth/session": { useAuth: () => ({ session: { user: { id: "administrator" } } }) },
    "../../lib/http/api": { ApiError, async request(path, options) {
      const body = options?.body === undefined ? undefined : JSON.parse(options.body);
      calls.push({ path, body, method: options?.method ?? "GET" });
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
        assert.ok([settingsPath, poolPath, "/site/admin/model-mappings"].includes(path), path);
        return { data: path === settingsPath ? settings : path === poolPath ? { version: 1, options } : mappings,
          reload: async () => {}, loading: false, error: "" };
      } },
    "../images/image-task-result": { ImageTaskActivity: Symbol() },
  };
  const exports = {};
  runInNewContext(code, { exports, require: id => { assert.ok(deps[id], id); return deps[id]; }, crypto,
    sessionStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) } });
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
  return { calls, queue, render, storage, ApiError, setSettings: data => { settings = data; } };
}

function find(node, type) {
  if (Array.isArray(node)) return node.flatMap(child => find(child, type));
  if (!node?.props) return [];
  return [...(node.type === type ? [node] : []), ...find(node.props.children, type)];
}
const choose = (node, value) => node.props.onChange({ target: { value } });
const button = (tree, text) => find(tree, "button").find(node => node.props.children === text);
const tick = () => new Promise(resolve => setImmediate(resolve));
async function save(h) { find(h.render(), "form")[0].props.onSubmit({ preventDefault() {} }); await tick(); }

test("加入生成模型时按版本保存模型池，保留编辑授权与排序，不回传只读字段", async () => {
  const edit = { model_id: editing, operation: "edit", description: "原图", sort_order: 9,
    enabled: true, agent_selectable: true, user_selectable: false };
  const h = harness([{ ...edit, model_name: "标准编辑", image_config: {}, capabilities: ["image_edit"] }]);
  choose(find(find(h.render(), "form")[1], "select").at(-1), generation);
  h.queue.push({ version: 2 });
  await find(h.render(), "form")[1].props.onSubmit({ preventDefault() {} });
  await tick();
  assert.deepEqual(h.calls, [{ path: poolPath, method: "PUT", body: { version: 1, options: [edit,
    { model_id: generation, operation: "generate", description: "", enabled: true, sort_order: 0,
      user_selectable: true, agent_selectable: true }] } }]);
});

test("生成、编辑按标准模型去重并分别保存或清空，不提交未修改槽位", async () => {
  const h = harness();
  let [generate, edit] = find(h.render(), "select");
  assert.deepEqual(find(generate, "option").map(node => node.props.value), ["", generation]);
  assert.deepEqual(find(edit, "option").map(node => node.props.value), ["", editing]);
  assert.equal(find(generate, "option")[1].props.children, "标准生成");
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
