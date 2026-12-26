// 本地演示环境需配置五档充值、自定义金额、两种付款方式、三款额度包和积分流水。
// 从已登录的设置页运行，不提交密码、支付或购买。每种宽度中断一次额度请求再重试。
async page => {
  const assert = (ok, message) => { if (!ok) throw new Error(message); };
  const url = new URL(page.url());
  assert(["localhost", "127.0.0.1"].includes(url.hostname) && url.pathname.startsWith("/settings"), "请先打开本地设置");
  page.setDefaultTimeout(5000);
  const button = name => page.getByRole("button", { name, exact: true });
  const tab = name => page.getByRole("tab", { name, exact: true }).click();
  const escape = () => page.keyboard.press("Escape");
  const loaded = async (path, action) => {
    const response = page.waitForResponse(r => r.request().method() === "GET" && new URL(r.url()).pathname === path);
    await action();
    assert((await response).ok(), `${path} 加载失败`);
  };
  const main = page.locator(".settings-main");
  const select = main.getByLabel("选择设置页面");
  const open = async (key, name) => {
    if (await select.isVisible()) await select.selectOption(key);
    else await page.getByRole("link", { name, exact: true }).click();
    await main.locator("h1").filter({ hasText: name }).waitFor({ state: "attached" });
  };
  const shot = async (width, key) => {
    await page.mouse.move(0, 0);
    await page.waitForTimeout(650);
    assert(await main.locator(".settings-body").evaluate(el => el.scrollWidth <= el.clientWidth), `${width} ${key} 横向溢出`);
    await page.screenshot({ path: `playwright/${width}-${key}.png` });
  };
  for (const width of [945, 375]) {
    await page.setViewportSize({ width, height: 848 });
    await open("account", "个人资料");
    const field = main.getByLabel("显示名称");
    const original = await field.inputValue();
    await shot(width, "account");
    await field.fill(" ");
    assert(await button("保存修改").isDisabled(), "空白名称不能提交");
    await button("取消").click();
    assert(await field.inputValue() === original, "取消未恢复名称");
    await field.fill("临时修改");
    await escape();
    await button("继续编辑").click();
    assert(await field.inputValue() === "临时修改", "丢失名称草稿");
    await button("取消").click();
    await open("security", "登录与安全");
    await shot(width, "security");
    await button("保存密码").click();
    assert(await main.locator("input:invalid").count() > 0, "空密码未拦截");
    await main.getByLabel("新密码").fill("short");
    await escape();
    await button("放弃修改").click();
    await page.locator(".modal-settings").waitFor({state:"hidden"});
    await page.goto(`${url.origin}/settings/billing`);
    const bars = main.locator(".credit-bars button");
    await bars.last().waitFor();
    assert(await bars.count() === 7, "七日图不完整");
    await shot(width, "billing");
    await loaded("/usage", () => button("刷新充值记录").click());
    await main.getByLabel("流水类型").selectOption("credit");
    await main.getByLabel("流水类型").selectOption("all");
    await bars.last().click();
    await tab("使用量");
    await tab("充值订单");
    await button("清除日期").click();
    await tab("使用量");
    await loaded("/cloud-computers", () => button("刷新云电脑用量").click());
    await tab("积分流水");
    await main.locator(".credit-filters > span").waitFor();
    const rows = main.locator(".credit-rows button");
    await rows.first().click();
    await page.getByText("流水编号").waitFor();
    await button("关闭").click();
    await button("充值").click();
    const form = page.locator(".recharge-form");
    await form.waitFor();
    assert(await form.getByRole("radio").count() === 6, "充值档位不全");
    for (const yuan of [10, 30, 50, 100, 200]) {
      const price = `¥${yuan}.00`;
      await form.getByText(price, {exact:true}).first().click();
      assert(await form.locator(".recharge-checkout strong").innerText() === price, "应付金额不符");
    }
    await form.getByText("自定义金额").click();
    const amount = form.getByLabel("充值金额", {exact:true});
    await amount.fill("0");
    assert(await button("下一步").isDisabled(), "零元充值未拦截");
    await amount.fill("42");
    await page.screenshot({path:`playwright/${width}-charge.png`});
    await button("下一步").click();
    const checkout = page.getByRole("region", {name:"充值收银台"});
    await checkout.getByText("¥42.00").waitFor();
    await checkout.getByText("4,200 积分").waitFor();
    const methods = checkout.getByRole("radio");
    assert(await methods.count() === 2 && await button("立即支付").isDisabled(), "付款方式初始状态不符");
    for (const method of await methods.all()) {
      await method.check();
      assert(await method.isChecked() && await button("立即支付").isEnabled(), "付款方式不可切换");
    }
    await page.screenshot({path:`playwright/${width}-pay.png`});
    await checkout.getByText("修改充值金额").click();
    assert(await amount.inputValue() === "42", "返回时丢失充值金额");
    await page.locator('[role="dialog"]:has(.recharge-form):focus-within').waitFor();
    await escape();
    await form.waitFor({state:"hidden"});
    await main.getByRole("button", {name:"充值", exact:true}).waitFor();
    await open("storage", "存储与下载");
    const refresh = button("刷新额度");
    const summary = main.locator(".storage-summary");
    await refresh.waitFor();
    await shot(width, "storage");
    const rect = await refresh.boundingBox();
    const box = await summary.boundingBox();
    assert(await refresh.evaluate(el => el.offsetWidth >= 44 && el.offsetHeight >= 44)
      && rect.y >= box.y && rect.y + rect.height <= box.y + box.height,
      "刷新必须与额度同行并保留触屏热区");
    const before = await summary.innerText();
    await page.route("**/storage/allowances", route => route.abort(), { times: 1 });
    await refresh.click();
    await main.getByRole("alert").filter({hasText:"额度更新失败"}).waitFor();
    assert(await summary.innerText() === before, "刷新失败清空了已有额度");
    await loaded("/storage/allowances", () => refresh.press("Enter"));
    await main.getByRole("alert").filter({hasText:"额度更新失败"}).waitFor({state:"hidden"});
    await loaded("/storage/allowances", () => refresh.click());
    const packages = main.locator(".storage-package-section .storage-package-row");
    assert(await packages.count() === 3, "额度套餐不全");
    for (const [index, row] of (await packages.all()).entries()) {
      const [name, price] = await row.locator("strong").allInnerTexts();
      await row.getByRole("button", {name:"购买"}).click();
      const confirm = page.locator(".storage-confirm");
      await confirm.getByText(name, {exact:true}).waitFor();
      await confirm.getByText(price, {exact:true}).waitFor();
      if (!index) {
        await page.waitForTimeout(650);
        await page.screenshot({path:`playwright/${width}-purchase.png`});
      }
      await button("取消").click();
      await confirm.waitFor({state:"hidden"});
    }
    await open("audit", "操作记录");
    await main.locator(".audit-pagination").waitFor();
    await shot(width, "audit");
    await loaded("/audit-logs", () => button("刷新日志").click());
    if (await button("下一页").isEnabled()) {
      await loaded("/audit-logs", () => button("下一页").click());
      await loaded("/audit-logs", () => button("上一页").click());
    }
    for (const [label, value] of [["动作", "auth.login"], ["资源类型", "session"]]) {
      const filter = main.getByLabel(label, {exact:true});
      await loaded("/audit-logs", () => filter.fill(value));
      await loaded("/audit-logs", () => filter.fill("no_match"));
      await main.locator(".audit-empty").waitFor();
      await loaded("/audit-logs", () => filter.clear());
    }
  }
}
