// 在已登录虚拟管理员的本地前端用 playwright-cli run-code --filename 运行。
async page => {
  const base = new URL(page.url()).origin;
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(base)) throw Error("请先打开本地前端");
  const previous = await page.evaluate(() => localStorage.getItem("youpu-theme"));
  const tab = await page.context().newPage();
  tab.setDefaultTimeout(5000);
  const trigger = tab.locator(".theme-trigger:visible").last();
  const menu = tab.locator(".choice-menu:popover-open");
  const check = (p, dark) => p.waitForFunction(color => getComputedStyle(document.body).backgroundColor === color,
    dark ? "rgb(25, 26, 28)" : "rgb(255, 255, 255)", {timeout:3000});
  const choose = async name => {
    await trigger.click();
    await menu.getByRole("option", {name, exact:true}).click();
  };
  try {
    await page.evaluate(() => localStorage.removeItem("youpu-theme"));
    await tab.emulateMedia({colorScheme:"light"});
    await tab.goto(base + "/image-studio");
    await trigger.waitFor();
    await check(tab,false);
    await tab.emulateMedia({colorScheme:"dark"});
    await check(tab,true);
    const draft = tab.locator("textarea:visible").first();
    await draft.fill("保留这段草稿");
    await choose("浅色");
    await check(tab,false);
    await check(page,false);
    await choose("深色");
    await check(page,true);
    if (await draft.inputValue() !== "保留这段草稿") throw Error("草稿丢失");
    await tab.emulateMedia({colorScheme:"light"});
    await tab.reload();
    await check(tab,true);
    for (const route of ["/", "/knowledge", "/resources", "/extensions", "/admin", "/settings"]) {
      await tab.goto(base + route);
      await trigger.waitFor();
      await check(tab,true);
      for (const width of [1440,375]) {
        await tab.setViewportSize({width,height:850});
        await trigger.click();
        await menu.locator("button:focus").waitFor();
        await tab.keyboard.press("Home");
        if (await menu.locator("button:focus").innerText() !== "跟随系统") throw Error(route + " 键盘导航异常");
        if (await tab.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw Error(route + " 横向溢出");
        await tab.screenshot({path:`output/theme-${route.slice(1)||"chat"}-${width}.png`});
        await tab.keyboard.press("Escape");
        await menu.waitFor({state:"hidden"});
        if (!await trigger.evaluate(el => el === document.activeElement)) throw Error(route + " 未恢复焦点");
      }
    }
    await choose("跟随系统");
    await check(tab,false);
  } finally {
    await tab.close();
    await page.evaluate(value => value === null ? localStorage.removeItem("youpu-theme") : localStorage.setItem("youpu-theme",value),previous);
  }
}
