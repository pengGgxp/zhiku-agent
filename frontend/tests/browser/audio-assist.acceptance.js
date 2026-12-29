async (page, base = "http://127.0.0.1:3286") => {
  const conversation = { id: "existing", title: "城市声音采集", updated_at: "2026-12-01T00:00:00Z", revision: 1,
    active_request_id: null, knowledge_bases: [], skill_ids: [], mcp_server_ids: [], messages: [
      { id: "before", role: "user", sequence: 1, content: "上一期的片头", status: "completed", citations: [], traces: [],
        work_reference: { kind: "audio", work_id: "second", version: 2 } },
    ] };
  const work = { work_id: "first", title: "树荫下的城市", version: 3, tasks: [], segments: {
    intro: { position: 0, role: "小满", voice_id: "v0", model_id: "flash", text: "城市里的树，究竟能让夏天凉快多少？" },
    detail: { position: 1, role: "林川", text: "树荫挡住了直射的阳光，叶片蒸发也会带走热量。" },
  } };
  let created = 0;
  const sends = [];
  await page.unrouteAll();
  await page.route(`${base}/api/**`, route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.slice(4);
    const send = json => route.fulfill({ json });
    if (path === "/auth/me") return send({ user: { id: "test", name: "本地测试", email: "test@example.invalid" }, csrf_token: "fixture" });
    if (path === "/audio/works/first") return send(work);
    if (path === "/audio/works/second") return send({ ...work, title: "夏日来信", work_id: "second", version: 2 });
    if (path === "/audio/works") return send({ items: [work], next_offset: null });
    if (path === "/audio/voices") return send({
      models: ["flash", "plus"].map(id => ({ id, name: `qwen-audio-3.1-tts-${id}`, instant: id === "flash",
        prices: { speech_synthesis: { specs: [
          { key: "input:tokens", unit_size: 1000, credits_per_unit: "0.15" },
          { key: "output:tokens", unit_size: 1000, credits_per_unit: "1.2" }] } } })),
      voices: ["龙安灵心", "龙安欢", "龙安风悦"].map((name, i) => ({ name, voice_id: `v${i}`,
        kind: "preset", models: { flash: "preset", plus: "preset" }, rate: 1, pitch: 1 })),
    });
    if (path === "/models/available") return send({ default_model_id: "model", models: [
      { id: "model", name: "验收模型", version: 1, capabilities: ["chat"], prices: {}, available: true,
        supports_tools: true, context_capacity: 128000, max_output_tokens: 4000 }] });
    if (path === "/conversations" && request.method() === "POST") {
      created++;
      return send({ ...conversation, id: "new", messages: [] });
    }
    if (path === "/conversations") return send({ items: [conversation], next_cursor: null });
    if (path === "/conversations/existing") return send(conversation);
    if (path === "/conversations/new") return send({ ...conversation, id: "new", messages: [] });
    if (path.endsWith("/messages")) {
      sends.push(request.postDataJSON());
      if (path === "/conversations/new/messages") return send({ request_id: "submitted" });
      return route.fulfill({ status: 409, json: { detail: "测试版本冲突" } });
    }
    if (path.endsWith("/events")) {
      const change = { name: "save_audio_script", call_id: "write", status: "completed",
        work_change: { kind: "audio", work_id: "second", version: 2, created: true } };
      const done = { id: "answer", role: "assistant", sequence: 2, content: "完成", status: "completed", citations: [], traces: [] };
      return route.fulfill({ contentType: "text/event-stream",
        body: `event: tool_result\ndata: ${JSON.stringify(change)}\n\nevent: done\ndata: ${JSON.stringify(done)}\n\n` });
    }
    if (path.endsWith("/context")) return send({ status: "idle", capacity: 128000, estimated_input_tokens: 500, output_reserve: 4000 });
    if (["/knowledge-bases", "/agent/mcp", "/agent/skills"].includes(path)) return send([]);
    return send({});
  });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 1360, height: 850 });
  await page.goto(`${base}/audio-studio?work=first`);
  await page.evaluate(() => {
    localStorage.setItem("work-scene:test:existing", JSON.stringify({ layout: "hidden", active: 0,
      tabs: [{ kind: "audio", id: "second", title: "夏日来信" }] }));
    localStorage.removeItem("work-scene:test:new");
    sessionStorage.removeItem("rag-chat-draft:test:new");
    sessionStorage.setItem("rag-chat-draft:test:existing", JSON.stringify({ text: "未发的草稿" }));
  });
  const button = name => page.getByRole("button", { name, exact: true });
  const screenshot = name => page.screenshot({ path: `playwright/${name}.png`, animations: "disabled" });
  await button("小满").click();
  await button("模型：qwen-audio-3.1-tts-flash").click();
  await page.getByRole("option", { selected: true }).waitFor();
  await screenshot("models");
  await page.keyboard.press("Escape");
  await screenshot("settings");
  const script = page.getByLabel("第 2 段文稿");
  const long = "树荫挡住了直射的阳光，叶片蒸发也会带走热量。\n\n沿着这条街走下去，你会发现每个路口都有不一样的声音。\n\n".repeat(4);
  await script.fill(long);
  await script.press("Control+Home");
  await screenshot("paragraph");
  await button("小满").click();
  await button("龙安灵心").click();
  await button("已选用").waitFor();
  await screenshot("voices");
  await page.setViewportSize({ width: 390, height: 844 });
  await screenshot("voices-mobile");
  await button("用此声音").first().click();
  await button("龙安欢").waitFor();
  await screenshot("settings-mobile");
  if (await script.inputValue() !== long || !page.url().endsWith("?work=first")) throw Error("切换声音丢失草稿");
  await page.evaluate(() => localStorage.removeItem("script:test:first"));
  await page.setViewportSize({ width: 1360, height: 850 });
  await page.reload();
  await button("选择第 2 段").click();
  if (await page.locator(".chat-main").count()) throw Error("独立创作加载了对话");
  await screenshot("studio");
  await button("Agent 协助 第 2 段").click();
  await button("选择已有对话").click();
  await page.locator("[data-search-result]").first().click();
  const input = page.getByRole("textbox", { name: "发送消息" });
  await page.getByText("上一期的片头").waitFor();
  if (!await input.isVisible()) throw Error("交接后输入框未显示");
  if (await input.inputValue() !== "未发的草稿") throw Error("未恢复会话草稿");
  await page.locator(".work-reference button").first().click();
  await button("树荫下的城市").waitFor();
  await button("打开音频作品").click();
  await button("夏日来信").waitFor();
  await button("树荫下的城市").click();
  await button("选择第 1 段").click();
  const bar = await page.locator(".work-toolbar").boundingBox();
  const editor = await page.locator(".work-editor").boundingBox();
  if (!bar || !editor || bar.x !== editor.x || bar.width !== editor.width) throw Error("标签栏没有贴合右侧作品区");
  await screenshot("split");
  await button("全屏").click();
  await page.reload();
  await page.locator('.work-surface[data-layout="floating"]').waitFor();
  await button("树荫下的城市").waitFor();
  await button("夏日来信").waitFor();
  if (await page.locator(".work-tabs > div").count() !== 2) throw Error("标签没有恢复");
  await page.setViewportSize({ width: 390, height: 844 });
  await screenshot("mobile");
  await button("专注对话").click();
  if (created || sends.length) throw Error("提前创建或发送");
  await button("发送问题").click();
  await page.getByText("测试版本冲突").first().waitFor();
  if (sends[0].work_reference.segment !== "detail" || created) throw Error("引用目标改变");
  await button("取消本条消息的作品引用").click();
  await page.goto(`${base}/audio-studio?work=first`);
  await button("Agent 协助 整篇").click();
  await input.fill("帮我润色");
  await button("发送问题").click();
  await page.waitForURL("**/?conversation=new");
  await button("夏日来信").waitFor();
  if (await page.locator(".work-reference").count()) throw Error("发送后重复引用");
  await button("关闭 夏日来信").click();
  await page.reload();
  await input.waitFor();
  if (await page.locator(".work-toolbar").count()) throw Error("已关闭的标签被重放");
  if (created !== 1 || sends.length !== 2 || sends[1].work_reference.segment) throw Error("首次发送异常");
  await page.goto(`${base}/audio-studio?voices=1`);
  await button("复刻声音").click();
  await button("返回").click();
  await button("设计声音").click();
  await button("返回").click();
  await button("用此声音").first().click();
  await button("龙安灵心").waitFor();
  await button("声音库").click();
  await button("已选用").waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  if (page.url() !== `${base}/audio-studio`) throw Error("关闭声音库没有返回首页");
  return { created, sends };
}
