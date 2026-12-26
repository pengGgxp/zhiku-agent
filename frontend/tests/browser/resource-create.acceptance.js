// 在已登录的本地资源库根目录运行，至少需要两个条目；只验证草稿，不提交文件。
async (page) => {
  const assert = (ok, message) => { if (!ok) throw new Error(message); };
  const url = new URL(page.url());
  assert(["localhost", "127.0.0.1"].includes(url.hostname) && url.pathname === "/resources" && !url.search, "请打开本地资源库根目录");
  const button = name => page.getByRole("button", { name, exact: true });
  const list = page.getByRole("listbox", { name: "资源内容" });
  const rows = list.getByRole("option");
  const input = page.getByRole("textbox", { name: "输入新项目名称" });
  const focused = target => target.evaluate(el => document.activeElement === el);
  await rows.nth(1).waitFor();
  await rows.first().press("Space");
  await rows.nth(1).press("Control+Space");
  const folder = button("新建文件夹");
  await folder.click();
  await input.fill("未完成的名称");
  await folder.click();
  assert(await input.inputValue() === "未完成的名称" && await focused(input), "重复点击不能重置名称");
  await input.fill(" ");
  await input.press("Enter");
  await list.getByRole("alert").filter({ hasText: "请输入名称" }).waitFor();
  await input.press("Tab");
  await page.keyboard.press("Escape");
  assert(await focused(folder), "取消后应回到新建文件夹");
  assert(await list.getByRole("option", { selected: true }).count() === 2, "取消后应恢复多选");
  await page.keyboard.press("Escape");
  for (const width of [1440, 1048, 761, 760, 375, 320]) {
    await page.setViewportSize({ width, height: 848 });
    for (const view of ["列表", "卡片"]) {
      await button(view).click();
      await button("新建文本文档").click();
      await page.waitForFunction(() => {
        const field = document.activeElement;
        return field.getAttribute("aria-label") === "输入新项目名称" && field.value.slice(field.selectionEnd) === ".txt";
      }, null, { timeout: 3000 });
      await page.keyboard.insertText("会议记录");
      assert(await input.inputValue() === "会议记录.txt", "输入名称应保留扩展名");
      for (const target of [input, button("创建"), button("取消新建"), button("上传"), folder]) {
        const rect = await target.boundingBox();
        assert(rect && rect.x >= 0 && rect.x + rect.width <= width, `${width} ${view} 控件溢出`);
      }
      await button("取消新建").click();
      assert(await focused(button("新建文本文档")), "取消后应回到新建文本文档");
    }
  }
  await button("列表").click();
  return "通过：连续新建、错误恢复、多选、焦点、扩展名、列表和卡片布局";
}
