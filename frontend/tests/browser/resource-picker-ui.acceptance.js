// 本地浏览器验收：选择模式复用资源页浏览器，并保持资源引用语义。
async (page, base = "http://127.0.0.1:3265", api = "http://127.0.0.1:8265") => {
  const rootFile = { path: "说明.txt", name: "说明.txt", kind: "file", size_bytes: 24,
    content_type: "text/plain", source: "resource_upload", updated_at: "2026-12-01T00:00:00Z" };
  const nestedFile = { path: "项目/模型.blend", name: "模型.blend", kind: "file", size_bytes: 8 * 1024 ** 3,
    content_type: "application/octet-stream", source: "resource_upload", updated_at: "2026-12-01T00:00:00Z" };
  const directory = { path: "项目", name: "项目", kind: "directory" };
  const linked = { id: "resource-model", ...nestedFile, revision: "r1" };
  const conversation = { id: "picker-chat", title: "资源选择验收", revision: 1, updated_at: "2026-12-01T00:00:00Z",
    active_request_id: null, messages: [], knowledge_bases: [], skill_ids: [], mcp_server_ids: [], compactions: [] };
  const linkedPaths = [], sent = [];
  await page.route(`${api}/**`, async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    const headers = { "access-control-allow-origin": base, "access-control-allow-credentials": "true",
      "access-control-allow-headers": "content-type,x-rag-request,x-csrf-token,x-request-id",
      "access-control-allow-methods": "GET,POST,OPTIONS" };
    const send = (json, status = 200) => route.fulfill({ json, headers, status });
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    if (path === "/auth/me") return send({ user: { id: "picker-user", name: "验收", email: "picker@example.invalid" }, csrf_token: "fixture" });
    if (path === "/auth/options") return send({});
    if (path === "/conversations") return send(request.method() === "POST" ? conversation : { items: [], next_cursor: null });
    if (path === "/conversations/picker-chat") return send(conversation);
    if (path === "/conversations/knowledge-catalog") return send({ knowledge_bases: [], documents: [], resources: [] });
    if (path === "/models/available") return send({ default_model_id: "chat-only", models: [
      { id: "chat-only", name: "普通对话模型", version: 1, capabilities: ["chat"], prices: {}, available: true,
        supports_tools: false, context_capacity: 128000, max_output_tokens: 4000 }] });
    if (path === "/knowledge-bases" || path === "/agent/mcp" || path === "/agent/skills") return send([]);
    if (path === "/search/availability") return send({ available: false });
    if (path === "/resources/browse") {
      const params = new URL(request.url()).searchParams;
      const current = params.get("path") || "", query = params.get("q") || "";
      const breadcrumbs = [{ name: "我的资源", path: "" }, ...(current ? [{ name: "项目", path: "项目" }] : [])];
      const items = current ? [nestedFile] : query ? [nestedFile] : [directory, rootFile];
      return send({ mode: "oss", items, breadcrumbs, has_more: false });
    }
    if (path === "/resources/by-path/file/link") {
      const value = request.postDataJSON();
      linkedPaths.push(value.path);
      return send(linked);
    }
    if (path === "/conversations/picker-chat/messages") {
      sent.push(request.postDataJSON());
      return send({ request_id: "picker-request" });
    }
    if (path === "/conversations/picker-chat/requests/picker-request/events") {
      return route.fulfill({ status: 200, headers: { ...headers, "content-type": "text/event-stream" },
        body: 'event: done\ndata: {"id":"picker-answer","sequence":1,"role":"assistant","content":"已收到","citations":[],"traces":[],"refused":false,"status":"completed"}\n\n' });
    }
    return send({});
  });

  await page.goto(base);
  await page.setViewportSize({ width: 1440, height: 960 });
  const input = page.getByRole("textbox", { name: "发送消息" });
  await input.fill("请分析这个资源");
  let choices = 0;
  const chooseResource = async () => {
    await page.getByRole("button", { name: "添加附件或引用资料" }).click();
    await page.getByRole("button", { name: "从我的资源添加附件" }).click();
    const picker = page.getByRole("dialog", { name: "选择资源" });
    if (choices === 1) await page.setViewportSize({ width: 390, height: 844 });
    await picker.getByRole("button", { name: "卡片" }).click();
    await picker.locator(".resource-browser-results.resource-masonry").waitFor();
    await picker.getByRole("button", { name: "列表" }).click();
    await picker.locator(".resource-browser-results.resource-rows").waitFor();
    const search = picker.getByRole("searchbox", { name: "搜索资源" });
    await search.fill("模型");
    await picker.getByRole("option", { name: "模型.blend", exact: true }).waitFor();
    await search.fill("");
    await picker.getByRole("option", { name: "项目", exact: true }).dblclick();
    await picker.getByRole("option", { name: "模型.blend", exact: true }).waitFor();
    if (choices === 0) await page.screenshot({ path: "output/playwright/issue265/resource-picker-1440.png", fullPage: true });
    else await page.screenshot({ path: "output/playwright/issue265/resource-picker-390.png", fullPage: true });
    await picker.getByRole("button", { name: "我的资源", exact: true }).click();
    await picker.getByRole("option", { name: "项目", exact: true }).dblclick();
    await picker.getByRole("option", { name: "模型.blend", exact: true }).dblclick();
    await picker.waitFor({ state: "hidden" });
    choices++;
  };
  await chooseResource();
  await chooseResource();
  const draft = await input.inputValue();
  await page.getByRole("button", { name: "添加附件或引用资料" }).click();
  await page.getByRole("button", { name: "从我的资源添加附件" }).click();
  await page.getByRole("dialog", { name: "选择资源" }).getByRole("button", { name: "关闭" }).click();
  if (await input.inputValue() !== draft) throw new Error("关闭资源选择器时草稿发生变化");
  if ((await input.inputValue()).split("@资源/项目/模型.blend").length !== 2)
    throw new Error("按资源 ID 去重失败");
  if (linkedPaths.length !== 2 || linkedPaths.some(path => path !== nestedFile.path))
    throw new Error(`直列资源未按路径登记：${JSON.stringify(linkedPaths)}`);
  const [request] = await Promise.all([
    page.waitForRequest(req => req.method() === "POST" && req.url() === `${api}/conversations/picker-chat/messages`),
    page.waitForResponse(response => response.request().method() === "POST"
      && response.url() === `${api}/conversations/picker-chat/messages`),
    page.getByRole("button", { name: "发送问题" }).click(),
  ]);
  const payload = request.postDataJSON();
  if (JSON.stringify(payload.resource_ids) !== JSON.stringify([linked.id]))
    throw new Error(`resource_ids 不正确：${JSON.stringify(payload.resource_ids)}`);
  if (payload.attachment_ids?.length)
    throw new Error("资源被错误转换成聊天附件");
  if (sent.length !== 1) throw new Error("发送请求未到达验收接口");
  return { resource_ids: payload.resource_ids, linked_paths: linkedPaths };
}
