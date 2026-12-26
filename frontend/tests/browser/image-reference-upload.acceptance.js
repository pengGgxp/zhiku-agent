// NEXT_PUBLIC_API_URL=http://127.0.0.1:8254 构建后，在仓库根目录用 playwright-cli run-code --filename 运行。
async page => {
  const base = "http://127.0.0.1:3254", api = "http://127.0.0.1:8254";
  const check = (ok, message) => { if (!ok) throw Error(message); };
  const tasks = [], reads = [], uploads = [], quotes = [], timings = [];
  const button = name => page.getByRole("button", { name, exact: true });
  const submit = page.locator(".studio-submit"), prompt = page.locator(".studio-writing textarea");
  const thumb = i => page.locator(".studio-thumb").nth(i);
  const spec = { size: "1024x1024", quality: "high", max_count: 2, max_references: 4 };
  const account = `testing-254-${Date.now()}`;
  page.setDefaultTimeout(4000); await page.unrouteAll();
  await page.route("**/*", async route => {
    const req = route.request(), { origin, pathname } = new URL(req.url());
    if (origin === base && pathname === "/image-studio")
      return route.fulfill({ path: "frontend/.next/server/app/image-studio.html", contentType: "text/html" });
    if (origin === base && pathname.startsWith("/_next/static/"))
      return route.fulfill({ path: "frontend/.next" + pathname.slice(6) });
    if (origin === base) return route.fulfill({ status: 204 });
    if (origin !== api) return route.fulfill({ status: 404 });
    const headers = { "access-control-allow-origin": base, "access-control-allow-credentials": "true",
      "access-control-allow-methods": "GET,PUT,POST,OPTIONS,DELETE", "access-control-allow-headers": "*" };
    const send = (json, status = 200) => route.fulfill({ json, headers, status });
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    if (pathname === "/models/available") return send({ providers: [] });
    if (pathname === "/auth/options") return send({ first_run: false });
    if (pathname === "/auth/me") return send({ user: { id: account, name: "测试" }, csrf_token: "test" });
    if (pathname === "/image-studio/models") return send({ models: ["generate", "edit"].map(operation =>
      ({ model_id: "test", model_name: "测试模型", operation, specs: [spec] })) });
    if (pathname === "/image-studio/quote") {
      quotes.push(req.postDataJSON());
      return send({ credits: ["2"], total_credits: "2" });
    }
    if (pathname === "/image-studio/tasks") { tasks.push(req.postDataJSON()); return send([]); }
    if (pathname.startsWith("/resources/")) reads.push(pathname);
    if (pathname === "/file-uploads") {
      const id = req.postDataJSON().request_id;
      uploads.push({ id, start: Date.now() });
      if (uploads.length === 1) await page.waitForTimeout(1000);
      return send({ id, part_size: uploads.length === 2 ? Math.ceil(req.postDataJSON().size_bytes / 2) : 1048576, parts: [], sealed: false });
    }
    if (req.method() === "DELETE") return send({});
    const id = pathname.split("/")[2];
    const index = uploads.map(u => u.id).lastIndexOf(id), u = uploads[index];
    if (pathname.includes("/parts/")) return send({ url: `${api}/oss/${id}` });
    if (pathname.startsWith("/oss/")) {
      u.put ??= Date.now();
      if (index === 1 && u.first) await page.waitForTimeout(1000);
      u.first = true; return send({}, index === 3 ? 503 : 200);
    }
    if (pathname.endsWith("/complete")) {
      u.confirm = Date.now();
      if ([2, 5, 7].includes(index)) await page.waitForTimeout(index === 2 ? 1000 : 2000);
      u.end = Date.now();
      return send({ id: `resource-${index}`, version: index + 2, path: `test-${index}.png` });
    }
    return send({ items: [] });
  });
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${base}/image-studio`);
  await prompt.fill("保留背景");
  const png = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 640; canvas.height = 480;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#4381bc"; ctx.fillRect(0, 0, 640, 480);
    return canvas.toDataURL().split(",")[1];
  });
  async function edit(position, existing = false) {
    if (existing) await button(`编辑图 ${position + 1}`).click();
    else await page.locator('.studio-sources input[type=file]').first().setInputFiles({
      name: `local-${position}.png`, mimeType: "image/png", buffer: Buffer.from(png, "base64") });
    const use = button("用作参考图");
    await use.click({ trial: true });
    const start = Date.now();
    await use.click();
    await page.locator(".studio-writing textarea:focus:enabled").waitFor({ timeout: 2000 });
    timings.push(Date.now() - start);
    await thumb(position).locator('img[src^="blob:"]').waitFor();
    check(await submit.isDisabled(), "未就绪时可提交");
    await page.keyboard.type("a");
  }
  for (const [i, status] of [/准备上传/, /上传中/, /正在确认/].entries()) {
    await edit(i);
    await thumb(i).getByText(status).waitFor();
    check(!uploads[i].end && await prompt.inputValue() === "保留背景" + "a".repeat(i+1), "上传阻塞或草稿丢失");
    await button("任务数量：1 个任务").click();
    await page.keyboard.press("Escape");
    await thumb(i).getByText("已就绪").waitFor();
  }
  await edit(1, true);
  await button("重试").waitFor();
  const src = i => thumb(i).locator("img").getAttribute("src");
  const failed = await src(1);
  check(await submit.isDisabled(), "失败后仍可提交");
  await page.screenshot({ path: "output/playwright/254-failed.png" });
  await button("重试").click();
  await thumb(1).getByText("已就绪").waitFor();
  check(failed === await src(1) && uploads[3].id === uploads[4].id, "重试未复用原图或上传会话");
  await edit(1, true);
  await thumb(1).getByText("正在确认").waitFor();
  const previous = await src(1);
  await edit(1, true);
  await thumb(1).getByText("已就绪").waitFor();
  check(previous !== await src(1) && !uploads[5].end, "未在上一次确认前完成替换");
  await page.setViewportSize({ width: 375, height: 844 });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await edit(2, true);
  await thumb(2).getByText("正在确认").waitFor();
  await page.screenshot({ path: "output/playwright/254-mobile.png" });
  await thumb(2).getByRole("button", { name: /移除图/ }).click();
  check(!uploads[7].end, "未在确认前移除");
  await page.waitForTimeout(2200);
  for (const url of [failed, previous]) {
    check(await page.evaluate(url => fetch(url).then(() => false, () => true), url), "旧预览地址未释放");
  }
  check(uploads[5].end && uploads[7].end && await page.locator(".studio-thumb").count() === 2, "迟到响应恢复了已移除的图片");
  check(!reads.length, "额外读取了资源");
  await submit.dblclick();
  await page.waitForTimeout(400);
  check(tasks.length === 1 && tasks[0].items.length === 1, "提交次数异常");
  const expected = [{ id: "resource-0", version: 2 }, { id: "resource-6", version: 8 }];
  for (const payload of [quotes.at(-1), tasks[0]])
    check(JSON.stringify(payload.items[0].references) === JSON.stringify(expected), "引用版本或顺序异常");
  check(tasks[0].items[0].prompt === "保留背景aaaaaaa", "连续编辑丢失输入");
  return { timings, phases: uploads.slice(0,3).map(u => [u.put-u.start, u.confirm-u.put, u.end-u.confirm]), tasks, reads };
}
