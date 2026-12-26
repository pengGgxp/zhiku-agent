// 在未登录的本地认证页运行，不发送凭据。
async page => {
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const button = name => page.getByRole("button", { name, exact: true });
  const canvas = page.locator(".auth-intro canvas");
  const sample = () => canvas.evaluate(node => {
    const { width, height } = node;
    const data = node.getContext("2d").getImageData(0, 0, width, height).data;
    let sum = 0;
    for (let i = 0; i < data.length; i += 404) sum += data[i];
    return sum;
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "no-preference", colorScheme: "light" });
  await canvas.waitFor();
  await page.waitForTimeout(300);
  const start = await sample();
  await page.waitForTimeout(450);
  check(start > 0 && start !== await sample(), "书页没有动");
  await button("暂停动画").click();
  await button("播放动画").waitFor();
  const paused = await sample();
  await page.waitForTimeout(400);
  check(paused === await sample(), "暂停后仍在绘制");
  await button("播放动画").click();
  await page.mouse.move(0, 0);
  await page.screenshot({ path: "login.png" });
  const target = new URL(page.url()).searchParams.get("returnTo");
  if (await page.getByRole("tab", { name: "密码登录" }).count())
    await page.getByRole("tab", { name: "密码登录" }).click();
  await page.getByLabel("邮箱", { exact: true }).fill("example@example.org");
  await page.locator("#auth-password").fill("example");
  await button("显示密码").click();
  check(await page.locator("#auth-password").getAttribute("type") === "text", "未显示密码");
  await page.getByRole("link", { name: "创建账号" }).click();
  await page.getByRole("heading", { name: "创建有谱账号" }).waitFor();
  await page.waitForTimeout(320);
  await page.screenshot({ path: "turn.png" });
  check(new URL(page.url()).searchParams.get("returnTo") === target, "丢失原目标");
  check(await page.locator('input[type=email]').inputValue() === "example@example.org", "邮箱丢失");
  check(!await page.locator("#auth-password").count() || !await page.locator("#auth-password").inputValue(), "密码被带入注册");
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "dark" });
  for (const width of [841, 840, 375, 320]) {
    await page.setViewportSize({ width, height: 812 });
    await page.waitForTimeout(200);
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `横向溢出 ${width}`);
    if (width === 375) await page.screenshot({ path: "mobile.png", fullPage: true });
  }
  check(await button("暂停动画").isHidden(), "减少动效时不应显示暂停");
  const still = await sample();
  await page.waitForTimeout(400);
  check(still > 0 && still === await sample(), "减少动效未生效");
  await page.getByRole("link", { name: "直接登录" }).click();
  await page.getByRole("heading", { name: "登录有谱" }).waitFor();
  check(new URL(page.url()).searchParams.get("returnTo") === target, "返回登录丢失原目标");
  await page.emulateMedia({ reducedMotion: null, colorScheme: null });
}
