// 在全新的 image_preview.py 测试实例（8255）和本地前端（3255）运行，使用独立浏览器会话。
async page => {
  const api = "http://127.0.0.1:8255", web = "http://127.0.0.1:3255";
  const { cookie } = await (await page.request.get(`${api}/__fixture/session`)).json();
  await page.context().addCookies([{ name: "rag_session", value: cookie, url: api }]);
  const history = async () => (await (await page.request.get(`${api}/image-studio/batches`)).json()).items;
  if ((await history()).length) throw Error("请重新启动隔离验收服务");
  await page.goto(web);
  async function send(text) {
    await page.bringToFront();
    const input = page.getByLabel("发送消息", { exact: true }).first();
    await input.fill(text);
    await input.press("Enter");
  }
  await send("生成四张海报，再把第二张背景换成蓝色");
  const links = page.locator('a[href^="/image-studio?batch="]');
  await links.nth(1).waitFor({ timeout: 60000 });
  const [studio] = await Promise.all([page.waitForEvent("popup"), links.nth(1).click()]);
  try {
    await studio.locator(".studio-sources img").waitFor();
    await studio.evaluate(() => sessionStorage.clear());
    await studio.reload();
    await studio.locator(".studio-card").nth(4).waitFor();
    const first = studio.locator(".studio-batch").first();
    if (await first.locator("h3").innerText() !== "换成蓝色背景") throw Error("没有定位编辑批次");
    await first.getByLabel("用作参考图").click();
    await studio.locator("textarea").fill("用户修改");
    await studio.getByRole("button", { name: /确认编辑/ }).click();
    await studio.locator(".studio-batch").first().locator(".studio-card .studio-star").waitFor();
    await studio.getByText("用户修改", { exact: true }).first().waitFor();
    await studio.locator(".studio-batch").filter({ hasText: "用户修改" }).locator(".studio-star").waitFor();
    await send("接手我刚才在工作台修改的图，改成蓝色");
    await links.nth(2).waitFor({ timeout: 60000 });
    const rows = await history();
    if (rows.length !== 4 || rows[3].files.length !== 4 || rows.some(row => row.status !== "completed"))
      throw Error("任务数量或状态不符");
    for (const index of [0, 1, 2]) {
      const source = rows[index + 1].files[index === 2 ? 1 : 0];
      const ref = rows[index].settings.references[0];
      if (source.id !== ref.id || source.version !== ref.version) throw Error("参考图或版本不符");
    }
    const total = rows.reduce((sum, row) => sum + Number(row.credits), 0);
    if (total !== 1.75) throw Error("图片结算不符");
    return { batches: rows.length, credits: total };
  } finally { await studio.close(); }
}
