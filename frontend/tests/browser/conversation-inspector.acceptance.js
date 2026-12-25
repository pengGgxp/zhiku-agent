// 在已登录的独立测试会话运行：前两轮分别有两处、一处行内引用，原件和交付文件为可读 Markdown。
async page => {
  const assert = (value, message) => { if (!value) throw new Error(message); };
  const button = name => page.getByRole("button", { name, exact: true });
  const panel = page.locator("#chat-inspector");
  const refs = page.locator("button.inline-citation");
  const original = button("查看原文件");
  const draft = page.locator(".composer textarea");
  await page.setViewportSize({ width: 1380, height: 850 });
  await page.reload();
  await refs.first().waitFor();
  const initial = await draft.inputValue();
  assert(!await panel.count(), "进入对话不自动打开资料");
  await draft.fill("补充手机端要求");
  await refs.first().click();
  await original.waitFor();
  for (const index of [1, 0]) {
    await button("下一处引用").click();
    await original.waitFor();
    assert(await refs.nth(index).getAttribute("aria-current") === "true", "引用切换不能跨回答");
  }
  await original.click();
  await panel.locator(".file-viewer-reading").waitFor();
  await page.keyboard.press("Escape");
  await original.waitFor();
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement === document.querySelector("button.inline-citation"));
  await button("显示对话侧栏").click();
  await panel.locator(".inspector-turn").nth(1).waitFor();
  await button("关闭详情").click();
  await page.locator("a.message-file").first().click();
  await panel.locator(".file-viewer-reading").waitFor();
  await button("关闭详情").click();

  await page.setViewportSize({ width: 390, height: 844 });
  await button("2 个来源").first().click();
  await panel.locator(".inspector-turn button").first().click();
  await original.waitFor();
  await page.keyboard.press("Escape");
  await panel.locator(".inspector-turn").waitFor();
  assert(await panel.locator(".inspector-turn").count() === 1, "本轮来源不能包含其他回答");
  await button("返回").click();
  await panel.waitFor({ state: "hidden" });
  assert(await draft.inputValue() === "补充手机端要求", "查看资料不能丢失草稿");
  await draft.fill(initial);

  const deny = route => route.fulfill({ json: { state: "unavailable" } });
  await page.route("**/citations/**", deny);
  try {
    await refs.last().click();
    await panel.getByText("原文不可用", { exact: true }).waitFor();
    assert(!await panel.locator("mark, .document-markdown, .inspector-excerpt > p").count(), "不可用时不能显示缓存摘录");
  } finally {
    await page.unroute("**/citations/**", deny);
  }
  await button("重新核对").click();
  await original.waitFor();
  await button("返回").click();
  await page.setViewportSize({ width: 1380, height: 850 });
}
