// 在已登录的 #238 隔离环境运行，使用两份已就绪的 Markdown 测试文档，不提交消息。
async page => {
  if (!page.url().startsWith("http://localhost:3238/")) throw Error("请先进入本地知识库测试环境");
  page.setDefaultTimeout(6000);
  const check = (ok, message) => { if (!ok) throw Error(message); };
  await page.setViewportSize({ width: 1340, height: 810 });
  await page.goto("http://localhost:3238/knowledge");
  await page.getByRole("button", { name: "海岸计划 · 项目资料", exact: true }).click();
  const rows = page.locator("tr:has(.document-status.ready) input");
  await rows.nth(0).check();
  await rows.nth(1).check();
  await page.locator("#kb-ask").click();
  const switcher = page.getByLabel("切换阅读文档");
  await switcher.selectOption({ index: 1 });
  const name = await switcher.locator("option:checked").innerText();
  const input = page.locator(".kb-agent textarea").first();
  check((await input.inputValue()).includes(name), "缺少第二份文档引用");
  await page.getByLabel("返回阅读").click();
  await page.getByRole("button", { name: "解析文本" }).click();
  await page.getByLabel("查找解析文本").fill("封面");
  await page.getByLabel("下一处").click();
  await page.locator(".kb-page mark").evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
  });
  await page.getByRole("button", { name: "加入对话", exact:true }).click();
  check(!await input.isVisible(), "加入对话不应打断阅读");
  await page.locator(".kb-paper header button").last().click();
  check((await input.inputValue()).includes("> 封面"), "选文没有进入草稿");
  await page.setViewportSize({ width: 390, height: 844 });
  check(!await switcher.isVisible() && await input.isVisible(), "手机端应切换为单栏");
  await page.getByLabel("返回阅读").click();
  await page.getByRole("button", { name: "返回", exact:true }).click();
  await page.waitForSelector("#kb-ask:focus");
  const boxes = await page.locator("tr[data-document-row]").evaluateAll(rows =>
    rows.map(row => [row.getBoundingClientRect().bottom, row.querySelector("button").getBoundingClientRect().bottom]));
  check(boxes.length && boxes.every(([bottom, button]) => button <= bottom + 1), "文件名溢出行边界");
}
