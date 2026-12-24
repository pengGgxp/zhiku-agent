// 使用 NEXT_DIST_DIR=.next-qw、NEXT_PUBLIC_API_URL=http://127.0.0.1:8214 构建后，
// 在仓库根目录通过 playwright-cli run-code --filename 运行。所有请求均在浏览器内拦截。
async page => {
  const base = "http://127.0.0.1:3214", api = "http://127.0.0.1:8214";
  const build = "frontend/.next-qw";
  const button = name => page.getByRole("button", { name, exact: true });
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const requests = [];
  await page.route("**/*", route => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin === base && pathname === "/image-studio")
      return route.fulfill({ path: `${build}/server/app/image-studio.html`, contentType: "text/html" });
    if (origin === base && pathname.startsWith("/_next/static/"))
      return route.fulfill({ path: build + pathname.slice("/_next".length) });
    if (origin !== api) return route.fulfill({ status: 404 });
    const headers = { "access-control-allow-origin": base, "access-control-allow-credentials": "true",
      "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "*" };
    const send = (json, status = 200) => route.fulfill({ json, headers, status });
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    if (pathname === "/auth/options") return send({ first_run: false });
    if (pathname === "/auth/me") return send({ user: { id: "prompt-test", name: "测试" }, csrf_token: "test" });
    if (pathname === "/image-studio/models") return send({ models: [] });
    if (pathname === "/models/available")
      return send({ providers: [{ id: "chat", name: "对话模型", prices: { chat: { input: 1 } } }] });
    if (pathname !== "/image-studio/prompt") return send({});
    requests.push(route.request().postData());
    if (requests.length === 1) return route.abort("failed");
    if (requests.length === 2) return send({ detail: { code: "prompt_already_accepted", message: "已受理" } }, 409);
    return send({ text: "逆光下的帆船" });
  });
  await page.goto(`${base}/image-studio`);
  for (const [mode, width] of [["生成", 1440], ["优化", 390]]) {
    requests.length = 0;
    await page.setViewportSize({ width, height: 844 });
    await page.getByLabel("画面描述").fill("帆船");
    await button(`${mode}提示词`).click();
    await button(`确认${mode}`).click();
    await button("重试原请求").waitFor();
    await page.reload();
    await button(`${mode}提示词`).click();
    check(await page.getByLabel("创作想法").inputValue() === "帆船", "刷新丢失了原草稿");
    await button("重试原请求").click();
    await page.getByText(/原请求已受理/).waitFor();
    check(requests[0] === requests[1], "重试改变了原请求");
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 700, height: 844 });
    await button(`${mode}提示词`).click();
    await page.getByText(/原请求已受理/).waitFor();
    check(await button("重试原请求").count() === 0, "已受理后仍可重试");
    await button(`新建${mode}请求`).click();
    await button(`确认${mode}`).waitFor();
    check(requests.length === 2, "未确认就提交了新请求");
    await button(`确认${mode}`).click();
    await button("采用提示词").click();
    check(requests.length === 3 && JSON.parse(requests[2]).request_id !== JSON.parse(requests[0]).request_id,
      "新请求未独立提交");
    check(await page.getByLabel("画面描述").inputValue() === "逆光下的帆船", "采用后未回填");
  }
}
