// 本地浏览器验收：拦截测试接口，检查多选文件到对话请求的完整传递。
async (page, base = "http://127.0.0.1:3250", api = "http://127.0.0.1:8250") => {
  const files = Array.from({ length: 12 }, (_, i) => {
    const name = `资料${String(i + 1).padStart(2, "0")}.txt`;
    return { id: `file-${i}`, path: name, name, kind: "file", size_bytes: 16, content_type: "text/plain",
      source: "resource_upload", updated_at: "2026-12-01T00:00:00Z" };
  });
  const conversation = { id: "batch", title: "资料整理", revision: 1, updated_at: files[0].updated_at,
    active_request_id: null, messages: [], knowledge_bases: [], skill_ids: [], mcp_server_ids: [], compactions: [] };
  const extra = { ...files[0], id: "extra", path: "extra.txt", filename: "extra.txt" };
  const picked = { ...files[0], id: "picked", path: "工程文件.blend", name: "工程文件.blend",
    size_bytes: 8 * 1024 ** 3, content_type: "application/octet-stream", version: 1, revision: "r1" };
  let attachmentRequests = 0;
  await page.route(`${api}/**`, async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    const headers = { "access-control-allow-origin": base, "access-control-allow-credentials": "true",
      "access-control-allow-headers": "content-type,x-rag-request,x-csrf-token,x-request-id", "access-control-allow-methods": "GET,POST,OPTIONS" };
    const send = json => route.fulfill({ json, headers });
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    if (path === "/auth/me") return send({ user: { id: "batch-user", name: "验收", email: "batch@example.invalid" }, csrf_token: "fixture" });
    if (path === "/resources/browse") {
      const items = [...files, picked];
      return send({ items, path: "", parent_path: null, breadcrumbs: [{ path: "", name: "我的资源" }], total: items.length, has_more: false });
    }
    if (path === "/resources/by-path/file/link") return send(picked);
    if (path.endsWith("/attachment")) attachmentRequests++;
    if (path === "/storage/allowances") return send({ used_bytes: 192, limit_bytes: 1024 });
    if (path === "/models/available") return send({ default_model_id: "model", models: [
      { id: "model", name: "验收模型", version: 1, capabilities: ["chat"], prices: {}, available: true,
        supports_tools: false, context_capacity: 128000, max_output_tokens: 4000 }] });
    if (path === "/conversations") return send(request.method() === "POST" ? conversation : { items: [], next_cursor: null });
    if (path === "/conversations/batch") return send(conversation);
    if (path === "/conversations/knowledge-catalog") return send({ knowledge_bases: [], documents: [], resources: [extra] });
    if (path.endsWith("/context")) return send({ eligible: true, status: "idle", estimated_input_tokens: 1200, capacity: 128000, output_reserve: 4000 });
    if (path === "/knowledge-bases" || path === "/agent/mcp" || path === "/agent/skills") return send([]);
    if (path.endsWith("/messages")) return route.fulfill({ status: 409, headers, json: { detail: "验收请求结束" } });
    return send({});
  });
  await page.goto(`${base}/resources`);
  const rows = page.getByRole("listbox", { name: "资源内容" }).getByRole("option");
  await rows.first().press("Space");
  for (let i = 1; i < files.length; i++) await rows.nth(i).press("Control+Space");
  await page.getByRole("button", { name: "问 Agent（12 个文件）" }).click();
  const input = page.getByRole("textbox", { name: "发送消息" });
  await input.click();
  await input.press("Control+End");
  await input.pressSequentially("summary @extra");
  await page.getByRole("option", { name: /extra.txt/ }).waitFor();
  await input.press("Enter");
  for (let i = 0; i < 2; i++) {
    await page.getByRole("button", { name: "添加附件或引用资料" }).click();
    await page.getByRole("button", { name: "从我的资源添加附件" }).click();
    const picker = page.getByRole("dialog", { name: "选择资源" });
    await picker.getByText(picked.name, { exact: true }).first().dblclick();
    await picker.waitFor({ state: "hidden" });
  }
  if ((await input.inputValue()).split(`@资源/${picked.path}`).length !== 2) throw new Error("资源未正确去重");
  const [request] = await Promise.all([
    page.waitForRequest(req => req.method() === "POST" && req.url() === `${api}/conversations/batch/messages`),
    page.getByRole("button", { name: "发送问题" }).click(),
  ]);
  const ids = request.postDataJSON().resource_ids;
  if (attachmentRequests || request.postDataJSON().attachment_ids?.length) throw new Error("资源不应转为附件");
  if (JSON.stringify(ids) !== JSON.stringify([...files, extra, picked].map(file => file.id))) throw new Error(`资源引用不完整：${JSON.stringify(ids)}`);
  return ids.length;
}
