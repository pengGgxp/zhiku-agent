import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";

// lib/http/api.ts 在构建期要求 NEXT_PUBLIC_API_URL；测试只验证逻辑与装配，不发真实请求。
process.env.NEXT_PUBLIC_API_URL ||= "http://127.0.0.1:1";

// 源文件按 Next 约定省略扩展名；这里只为原生 Node 测试补齐解析。
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith(".") && !/\.(?:ts|tsx|mjs|js|json)$/.test(specifier)) {
      return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
});

// 解析钩子必须在模块链接前生效，因此这里用动态导入。
const { isDirty, errorFeedback, emptyFeedback } = await import("../features/admin/resources/resources-form-state.ts");
const { ApiError } = await import("../lib/http/api.ts");

test.after(() => hooks.deregister());

const feature = (name) => {
  const folder = name.startsWith('skill') ? 'extensions/skills' : name.startsWith('cloud') ? 'cloud-computer'
    : name.startsWith('search') ? 'search' : name.startsWith('storage') ? 'resources/storage' : 'admin/resources';
  return readFileSync(new URL(`../features/${folder}/${name}`, import.meta.url), "utf8");
};
const app = (rel) => readFileSync(new URL(`../app/admin/${rel}`, import.meta.url), "utf8");

test("草稿脏判定基于整体结构比较，未改动时不报脏", () => {
  const base = { version: 1, enabled: true, bucket: "b" };
  assert.equal(isDirty(base, base), false);
  assert.equal(isDirty({ ...base, bucket: "c" }, base), true);
  assert.equal(isDirty(base, null), true);
});

test("失败回执区分冲突与普通错误，保留原因文案", () => {
  const ok = emptyFeedback();
  assert.deepEqual(ok, { notice: "", error: "", conflict: false });

  const generic = errorFeedback(new Error("保存失败，请重试"), "保存失败，请重试");
  assert.equal(generic.conflict, false);
  assert.equal(generic.error, "保存失败，请重试");

  const conflict = new ApiError(409, "配置已更新");
  const feedback = errorFeedback(conflict, "保存失败");
  assert.equal(feedback.conflict, true);
  assert.equal(feedback.error, "配置已更新");
});

test("四个页面只装配业务组件，业务实现位于各自的功能目录", () => {
  assert.ok(app("search/page.tsx").includes("SearchBoard"));
  assert.ok(app("skills/page.tsx").includes("SkillsBoard"));
  assert.ok(app("storage/page.tsx").includes("StorageConnectionBoard"));
  assert.ok(app("storage/page.tsx").includes("StorageQuotaBoard"));
  assert.ok(app("cloud-computer/page.tsx").includes("CloudComputerBoard"));

  // 页面不再内联真实接口路径与表单实现，避免两套可编辑页面。
  assert.equal(app("search/page.tsx").includes("/site/admin/search"), false);
  assert.equal(app("cloud-computer/page.tsx").includes("/site/admin/cloud-computer"), false);
  assert.equal(app("storage/page.tsx").includes("/site/admin/storage"), false);
});

test("技能新建与详情装配同一编辑器组件", () => {
  assert.ok(app("skills/new/page.tsx").includes("SkillEditorBoard"));
  assert.ok(app("skills/[id]/page.tsx").includes("SkillEditorBoard"));
});

test("业务组件接入各自真实接口，不新增后端路由", () => {
  const api = feature("resources-api.ts");
  assert.ok(api.includes("/site/admin/search"));
  assert.ok(api.includes("/site/admin/search/test"));
  assert.ok(api.includes("/site/admin/skills"));
  assert.ok(api.includes("/site/admin/storage"));
  assert.ok(api.includes("/site/admin/storage/test"));
  assert.ok(api.includes("/site/admin/cloud-computer"));
  assert.ok(api.includes("/site/admin/cloud-computer/check"));

  assert.ok(feature("search-board.tsx").includes("saveSearchSettings"));
  assert.ok(feature("search-board.tsx").includes("testSearch"));
  assert.ok(feature("skills-board.tsx").includes("fetchSkills"));
  assert.ok(feature("storage-connection-board.tsx").includes("saveStorageConnection"));
  assert.ok(feature("storage-quota-board.tsx").includes("/site/admin/storage/quotas"));
  assert.ok(feature("cloud-computer-board.tsx").includes("saveCloudComputerSettings"));
});

test("四个表单页统一未保存拦截与冲突回执，不伪装已保存", () => {
  for (const name of ["search-board.tsx", "cloud-computer-board.tsx"]) {
    const board = feature(name);
    assert.ok(board.includes("useAdminChanges"), `${name} 接入未保存拦截`);
    assert.ok(board.includes("有未保存的修改"), `${name} 显示未保存状态`);
    assert.ok(board.includes("409") === false, `${name} 不硬编码状态码`);
    assert.ok(board.includes("errorFeedback"), `${name} 用统一失败回执`);
    assert.ok(board.includes("conflict"), `${name} 保留冲突提示`);
    assert.ok(board.includes("已保存") && board.includes("保存失败"), `${name} 区分保存成功与失败`);
  }
  // 存储两个页签同样接入未保存拦截与冲突回执。
  for (const name of ["storage-connection-board.tsx", "storage-quota-board.tsx"]) {
    const board = feature(name);
    assert.ok(board.includes("useAdminChanges"), `${name} 接入未保存拦截`);
    assert.ok(board.includes("errorFeedback"), `${name} 用统一失败回执`);
    assert.ok(board.includes("conflict"), `${name} 保留冲突提示`);
  }
});

test("敏感操作与付费测试在执行前明确确认", () => {
  // 联网搜索测试会扣费，需确认后执行，并使用固定 request_id 避免重复计费。
  const search = feature("search-board.tsx");
  assert.ok(search.includes("测试联网搜索"));
  assert.ok(search.includes("扣除积分"));
  assert.ok(search.includes("crypto.randomUUID"));

  // 清除密钥为敏感操作，确认后才停用。
  const searchClear = search;
  assert.ok(searchClear.includes("清除搜索密钥"));
  assert.ok(searchClear.includes("停用联网搜索"));

  const cloud = feature("cloud-computer-board.tsx");
  assert.ok(cloud.includes("清除云电脑密钥"));
  assert.ok(cloud.includes("停止开放新环境"));
  assert.ok(cloud.includes("确认清除"));

  const storage = feature("storage-connection-board.tsx");
  assert.ok(storage.includes("清除已保存的凭据"));
});

test("技能列表有搜索、状态筛选、分页与空态", () => {
  const board = feature("skills-board.tsx");
  assert.ok(board.includes("搜索 Skill"));
  assert.ok(board.includes("市场状态"));
  assert.ok(board.includes("Pagination"));
  assert.ok(board.includes("暂无符合条件的 Skill"));
  assert.ok(board.includes("已上架"));
});

test("技能编辑器保留检查、导入、保存、上下架与删除的确认流程", () => {
  const editor = feature("skill-editor-board.tsx");
  assert.ok(editor.includes("检查文件"));
  assert.ok(editor.includes("导入 Skill 包"));
  assert.ok(editor.includes("保存并上架"));
  assert.ok(editor.includes("下架"));
  assert.ok(editor.includes("删除此 Skill"));
  assert.ok(editor.includes("useAdminChanges"));
  assert.ok(editor.includes("有未保存的修改"));
});

test("存储页签切换前对未保存草稿做拦截", () => {
  const page = app("storage/page.tsx");
  assert.ok(page.includes("有尚未保存的修改，要放弃吗"));
  assert.ok(page.includes("onState"));
});

test("技能补充资料与 markdown 拆分逻辑集中在功能目录", () => {
  assert.ok(feature("skill-resources.tsx").includes("SkillResources"));
  const markdown = feature("skill-markdown.ts");
  assert.ok(markdown.includes("splitSkillMarkdown"));
  assert.ok(markdown.includes("updateSkillMarkdown"));
});
