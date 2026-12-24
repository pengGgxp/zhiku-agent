import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

process.env.NEXT_PUBLIC_API_URL = "http://127.0.0.1:8215";
const hooks = registerHooks({ resolve(specifier, context, next) {
  return next(specifier.endsWith("/http/api") ? `${specifier}.ts` : specifier, context);
} });
const { directUpload } = await import("../features/resources/direct-upload.ts");
hooks.deregister();

function browser() {
  const storage = new Map(), requests = [], sent = [], ids = [];
  globalThis.window = { setTimeout, clearTimeout };
  globalThis.sessionStorage = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key) };
  globalThis.fetch = async (url, options) => {
    requests.push([options.method, url]);
    if (options.method === "DELETE") return new Response(null, { status: 204 });
    if (url.endsWith("/file-uploads")) {
      ids.push(JSON.parse(options.body).request_id);
      return Response.json({ id: ids.at(-1), part_size: 3, parts: sent.length ? [1] : [] });
    }
    if (url.endsWith("/complete")) return Response.json({ id: "completed" });
    return Response.json({ url: `https://test.invalid/testing/215/${url.split("/").at(-1)}` });
  };
  globalThis.XMLHttpRequest = class {
    upload = {};
    open(method, url) { this.url = url; }
    abort() { this.onabort(); this.onloadend(); }
    send(blob) {
      sent.push([this.url, blob.size]);
      this.upload.onprogress({ loaded: 1 });
      this.status = sent.length === 2 ? 500 : 200;
      this.onload();
      this.onloadend();
    }
  };
  return { storage, requests, sent, ids };
}

test("刷新后复用会话，只传缺失分片，按实际字节更新进度", async () => {
  const { storage, requests, sent, ids } = browser();
  const progress = [];
  const run = () => directUpload(new File(["abcde"], "a.txt", { lastModified: 42 }), "owner",
    { source: "resource_upload" }, new AbortController().signal, value => progress.push(value));
  await assert.rejects(run(), /上传失败/);
  assert.match(requests.at(-1)[1], /resumable=true/);
  assert.deepEqual(await run(), { id: "completed" });
  assert.equal(ids[0], ids[1]);
  assert.deepEqual(sent.map(([url, size]) => [url.at(-1), size]), [["1", 3], ["2", 2], ["2", 2]]);
  assert.deepEqual(progress, [1, 3, 4, 3, 4, 5]);
  assert.equal(storage.size, 0);
});

test("取消聊天上传会中止传输、清理会话且不确认", async () => {
  const { storage, requests } = browser();
  const controller = new AbortController();
  await assert.rejects(directUpload(new File(["abcdef"], "a.txt"), "owner",
    { source: "chat_upload" }, controller.signal, () => controller.abort()));
  assert.match(requests.at(-1)[1], /resumable=false/);
  assert.ok(!requests.some(([, url]) => url.endsWith("/complete")));
  assert.equal(storage.size, 0);
});
