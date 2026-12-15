// 在 #182 隔离环境运行：提供管理员和普通用户的 Playwright 登录状态；本脚本只读，不发送模型请求。
const assert = require("node:assert/strict");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");

function localhostOrigin(value) {
  const url = new URL(value);
  assert.equal(url.protocol, "http:");
  assert.equal(url.hostname, "127.0.0.1", "验收只允许明确的本地隔离环境");
  return url.origin;
}

const app = localhostOrigin(process.env.APP_ORIGIN || "http://127.0.0.1:3175");
const api = localhostOrigin(process.env.API_ORIGIN || "http://127.0.0.1:18175");
const money = /^\d+(?:\.\d+)?$/;
const privateFields = new Set(["api_key", "encrypted_api_key", "base_url", "connection_id", "connection_name",
  "mapping_id", "provider_id", "upstream_model", "priority", "cost_prices", "sales_multiplier",
  "default_multiplier", "multiplier_override", "effective_multiplier"]);

function verifyPublic(value) {
  if (!value || typeof value !== "object") return;
  for (const [key, nested] of Object.entries(value)) {
    assert.ok(!privateFields.has(key), `公开目录不应返回 ${key}`);
    if (key === "credits_per_unit" && nested !== null) {
      assert.equal(typeof nested, "string");
      assert.match(nested, money, "出售报价不得丢失十进制精度");
    }
    verifyPublic(nested);
  }
}

async function responseOnPage(page, route, endpoint) {
  const matches = async (response) => {
    const url = new URL(response.url());
    if (url.origin !== api || url.pathname !== endpoint || response.request().method() !== "GET") return false;
    if (response.status() === 401) throw new Error(`${endpoint} 登录状态无效`);
    return true;
  };
  const [response, navigation] = await Promise.all([
    page.waitForResponse(matches),
    page.goto(`${app}${route}`, { waitUntil: "domcontentloaded" }),
  ]);
  assert.equal(navigation?.status(), 200, `页面 ${route} 必须可打开`);
  assert.equal(response.status(), 200, `${endpoint} 必须请求真实隔离 API`);
  assert.equal(new URL(page.url()).pathname, route, `页面 ${route} 不应重定向到登录`);
  return response.json();
}

async function assertNoHorizontalOverflow(page, width) {
  const actual = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    content: document.documentElement.scrollWidth,
  }));
  assert.ok(actual.content <= actual.viewport + 1, `视口 ${width} 横向溢出：${JSON.stringify(actual)}`);
}

async function main() {
  const adminState = process.env.UNIFIED_ADMIN_STATE;
  const userState = process.env.UNIFIED_USER_STATE;
  assert.ok(adminState && userState && adminState !== userState, "请提供独立的隔离管理员和普通用户登录状态文件");
  const executablePath = process.env.CHROMIUM_EXECUTABLE;
  const browser = await chromium.launch(executablePath ? { executablePath } : {});
  try {
    for (const width of [1440, 390]) {
      const viewport = { width, height: width === 390 ? 844 : 1000 };
      const admin = await browser.newContext({ storageState: adminState, viewport });
      const user = await browser.newContext({ storageState: userState, viewport });
      try {
        const adminPage = await admin.newPage();
        const adminErrors = [];
        adminPage.on("pageerror", (error) => adminErrors.push(error.message));
        const catalog = await responseOnPage(adminPage, "/admin/unified-models", "/site/admin/unified-models");
        assert.ok(catalog.items?.length > 0, "测试库须已配置标准模型");
        for (const item of catalog.items) {
          assert.equal(typeof item.version, "number");
          assert.equal(typeof item.sales_multiplier, "string");
        }
        await adminPage.getByRole("link", { name: catalog.items[0].name, exact: true }).first().waitFor();
        await assertNoHorizontalOverflow(adminPage, width);
        assert.deepEqual(adminErrors, []);

        const userPage = await user.newPage();
        const userErrors = [];
        userPage.on("pageerror", (error) => userErrors.push(error.message));
        const directory = await responseOnPage(userPage, "/", "/models/available");
        const models = directory.models;
        assert.ok(models?.length > 0, "普通用户应至少有一个可用标准模型");
        verifyPublic(directory);
        const capabilities = new Set();
        for (const model of models) {
          assert.ok(model.id && model.name && model.prices);
          for (const capability of model.capabilities) {
            assert.ok(model.prices[capability], `${model.name} 缺少 ${capability} 的公开报价`);
            capabilities.add(capability);
          }
        }
        if (directory.default_model_id !== null) assert.ok(models.some((model) => model.id === directory.default_model_id));
        await assertNoHorizontalOverflow(userPage, width);
        assert.deepEqual(userErrors, []);
        console.log(`${width}px：管理目录 ${catalog.items.length} 项；用户目录 ${models.length} 项；公开能力：${[...capabilities].sort().join(", ")}`);
      } finally {
        await user.close();
        await admin.close();
      }
    }
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
