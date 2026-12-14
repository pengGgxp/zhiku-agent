// #173 方案 A「一键同步」真实浏览器验收：隔离夹具后端，不触碰真实价格或数据库。
//
// 覆盖：拉取来源信息、预览差异四态、全选/取消、manual_pricing 警告仍可显式选择、
// 应用确认文案声明不改倍率、桌面与 390 窄屏无溢出。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");

const origin = process.env.APP_ORIGIN || "http://127.0.0.1:3173";
const shots = process.env.SHOT_DIR || path.join(__dirname, "..", "..", "..", "output", "playwright", "pricing-import-173");

async function main() {
  fs.mkdirSync(shots, { recursive: true });
  const browser = await chromium.launch(process.env.CHROMIUM_EXECUTABLE
    ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {});
  const results = [];
  const record = (name, detail) => { results.push({ name, ...detail }); console.log(`✔ ${name}`, detail && JSON.stringify(detail)); };
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error && error.message || error)));
    page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });

    await page.goto(`${origin}/admin/pricing`, { waitUntil: "networkidle" });
    await page.waitForSelector(".import-section", { timeout: 15000 });

    // 1. 同步入口存在，且默认不展开（不干扰手动定价主任务）
    const trigger = page.getByRole("button", { name: /一键同步/ });
    assert.equal(await trigger.count(), 1, "应有「一键同步」入口");
    record("同步入口", { visible: await trigger.isVisible() });

    await trigger.click();
    await page.waitForSelector(".import-source", { timeout: 15000 });

    // 2. 来源信息：版本、获取时间、数据状态、1:1 换算声明
    const sourceText = await page.locator(".import-source").innerText();
    record("来源信息", { sourceText });
    assert.match(sourceText, /models\.dev/);
    assert.match(sourceText, /获取时间/);
    assert.match(sourceText, /公开模型/);
    assert.match(sourceText, /1:1/, "必须声明 1:1 换算");
    assert.match(sourceText, /无汇率、利润或手续费/, "必须声明无汇率/利润/手续费");
    assert.match(sourceText, /已获取最新数据/);

    // 3. 预览差异
    await page.getByRole("button", { name: /预览差异/ }).click();
    await page.waitForSelector(".import-summary", { timeout: 15000 });
    const summary = await page.locator(".import-summary").innerText();
    record("差异统计", { summary });
    assert.match(summary, /新增/);
    assert.match(summary, /更新/);
    assert.match(summary, /不可同步/);

    // 4. 默认只显示可应用项（无变化/不可同步隐藏）
    let rows = await page.locator(".import-row").count();
    record("默认可见行数", { rows });
    assert.equal(rows, 3, "默认应只显示 2 个新增 + 1 个更新");

    // 5. 打开「显示无变化与不可同步」后四态齐全
    await page.getByLabel(/显示无变化与不可同步/).check();
    await page.waitForTimeout(300);
    rows = await page.locator(".import-row").count();
    const actions = await page.locator(".import-action").allInnerTexts();
    record("全部差异行", { rows, actions });
    assert.equal(rows, 7, "全部差异应为 7 条");
    for (const label of ["新增", "更新", "无变化", "不可同步"]) {
      assert.ok(actions.includes(label), `应展示「${label}」`);
    }

    // 6. 不可同步必须给出中文原因，且不含裸枚举
    const reasons = await page.locator(".import-row-reason").allInnerTexts();
    record("不可同步原因", { reasons });
    assert.ok(reasons.length >= 2, "应有不可同步原因说明");
    for (const reason of reasons) {
      assert.match(reason, /[\u4e00-\u9fa5]/, "原因应有中文说明");
      assert.doesNotMatch(reason, /(missing_|tiered_|precision_|unsupported_|invalid_|alias_|version_|source_)/,
        "不得把枚举名直接展示给管理员");
    }
    assert.ok(reasons.some((text) => /分档/.test(text)), "分档计价应说明原因");
    assert.ok(reasons.some((text) => /精度/.test(text)), "精度溢出应说明原因");

    // 7. manual_pricing 是警告：仍可勾选，但提示需确认
    const manualRow = page.locator(".import-row").filter({ hasText: "模型一" });
    const manualWarning = await manualRow.locator(".import-row-reason").getAttribute("data-warning");
    record("手动定价警告标记", { manualWarning });
    assert.equal(manualWarning, "true", "manual_pricing 应标记为警告而非阻断");
    const manualCheck = manualRow.locator('input[type=checkbox]');
    assert.equal(await manualCheck.isChecked(), true, "警告项默认仍可被选中");

    // 8. 取消全选 → 确认按钮禁用并提示
    await page.getByLabel(/全选可同步项/).uncheck();
    await page.waitForTimeout(200);
    const applyButton = page.getByRole("button", { name: /确认应用/ });
    assert.equal(await applyButton.isDisabled(), true, "未选择时不能应用");
    record("未选择时禁用应用", { disabled: true });

    // 9. 全选后数量与可应用项一致，且确认文案声明不改倍率
    await page.getByLabel(/全选可同步项/).check();
    await page.waitForTimeout(200);

    // 9b. 手动定价项必须显式确认后才能应用（未确认时按钮禁用）
    const confirmBefore = page.getByRole("button", { name: /确认应用/ });
    assert.equal(await confirmBefore.isDisabled(), true,
      "存在手动定价项且未确认时，不能应用");
    const blockedNote = await page.getByText(/需先确认覆盖手动定价的模型/).isVisible();
    record("手动覆盖未确认时阻断", { blockedNote });
    assert.equal(blockedNote, true);

    // 9c. 勾选显式确认后按钮可用
    await page.getByLabel(/我确认要用公开报价覆盖它们/).check();
    await page.waitForTimeout(200);
    assert.equal(await confirmBefore.isEnabled(), true, "确认后应可应用");
    record("手动覆盖确认后可应用", { enabled: true });

    // 9d. 选择集合变化后，覆盖授权必须重置（避免沿用旧授权覆盖新选择）
    const anySelectable = page.locator(".import-row").filter({ hasNot: page.locator('[disabled]') })
      .locator('input[type=checkbox]').first();
    const beforeToggle = await confirmBefore.isEnabled();
    await anySelectable.click();
    await page.waitForTimeout(250);
    const afterToggle = await confirmBefore.isEnabled();
    record("选择变化后覆盖授权重置", { beforeToggle, afterToggle });
    assert.equal(afterToggle, false, "改动选择后必须重新确认，不能沿用上次授权");
    const resetCheck = page.getByLabel(/我确认要用公开报价覆盖它们/);
    assert.equal(await resetCheck.isChecked(), false, "确认框应被清除");
    // 恢复选择与确认，继续后续流程。
    await anySelectable.click();
    await page.waitForTimeout(150);
    await resetCheck.check();
    await page.waitForTimeout(150);
    assert.equal(await confirmBefore.isEnabled(), true, "重新确认后应可应用");

    const confirmText = await page.locator(".import-confirm").innerText();
    record("确认区文案", { confirmText });
    assert.match(confirmText, /不改变/, "必须声明不改变倍率等配置");
    assert.match(confirmText, /供应商倍率/);
    assert.match(confirmText, /基准积分/);
    assert.match(confirmText, /3/, "确认数量应为 3 个可应用项");

    // 10. 前后价格对比：更新项应同时显示旧价与新价
    const priceText = await manualRow.locator(".import-row-prices").innerText();
    record("更新项前后价格", { priceText });
    // 三项都要列出：漏掉缓存读取会让管理员以为它没变。
    for (const label of ["输入", "缓存读取", "输出"]) {
      assert.match(priceText, new RegExp(label), `应列出「${label}」的写入价`);
    }
    // 单位从 1,000,000 变成 1,000，必须分别标注，否则同一数字会被误读量级。
    assert.match(priceText, /原 积分 \/ 1,000,000 Token → 新 积分 \/ 1,000 Token/,
      "单位变化时必须同时标注原单位与新单位");
    record("单位变化分别标注", { unitChanged: true });
    const beforeCount = await manualRow.locator(".import-price-before").count();
    assert.ok(beforeCount >= 1, "更新项应显示原价");

    // 10b. 模型信息（能力/上下文）可用于核对是同一个模型
    const facts = await manualRow.locator(".import-row-facts").innerText();
    record("模型信息", { facts });
    assert.match(facts, /上下文/, "应展示上下文容量");
    assert.match(facts, /输出上限/, "应展示输出上限");
    assert.match(facts, /输入 text/, "应展示输入模态");

    // 11. 桌面截图
    await page.screenshot({ path: path.join(shots, "import-desktop-1440.png"), fullPage: true });
    record("桌面截图", { file: "import-desktop-1440.png" });

    // 12. 窄屏 390 无横向溢出
    await page.setViewportSize({ width: 390, height: 900 });
    await page.waitForTimeout(600);
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    record("窄屏溢出检查", overflow);
    assert.ok(overflow.scrollWidth <= overflow.clientWidth + 1,
      `390 宽不应横向溢出：${JSON.stringify(overflow)}`);
    await page.screenshot({ path: path.join(shots, "import-narrow-390.png"), fullPage: true });
    record("窄屏截图", { file: "import-narrow-390.png" });

    // 13. 应用并确认回执
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.waitForTimeout(300);
    await page.getByRole("button", { name: /确认应用/ }).click();
    await page.waitForSelector(".billing-notice", { timeout: 15000 });
    const applied = await page.locator(".billing-notice").innerText();
    record("应用回执", { applied });
    assert.match(applied, /已应用 3 个模型/);
    // 应用后选择区应清空，避免重复提交同一批（等状态落地）。
    await page.waitForFunction(() => !document.querySelector(".import-summary"), { timeout: 10000 });
    assert.equal(await page.locator(".import-summary").count(), 0, "应用后应退出预览态");
    record("应用后退出预览", { cleared: true });

    record("页面错误", { errors });
    assert.deepEqual(errors, [], "关键流程不应出现前端报错");
    fs.writeFileSync(path.join(shots, "results.json"), JSON.stringify(results, null, 2));
    console.log(JSON.stringify({ ok: true, total: results.length }, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error("验收失败:", error && error.stack || error);
  process.exit(1);
});
