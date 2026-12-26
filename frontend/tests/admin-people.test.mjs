import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";

// lib/http/api.ts 在构建期要求 NEXT_PUBLIC_API_URL；测试只验证参数转换与源码契约，不发真实请求。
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

test.after(() => hooks.deregister());

const {
  buildFeedbackQuery,
  normalizeFeedbackFilter,
  readFeedbackFilter,
} = await import("../features/site/feedback-filters.ts");
const { defaultModelOptionsPath, getUser, saveUserModelPolicy } = await import("../features/auth/users/api.ts");
const { preferenceDraft, preferenceUpdate, validMultiplier } = await import("../features/auth/users/user-model-preferences.ts");

const feature = (name) => {
  const folder = /^(feedback|announcements|site-settings)/.test(name) ? 'site' : 'auth/users';
  return readFileSync(new URL(`../features/${folder}/${name}`, import.meta.url), "utf8");
};
const page = (name) => readFileSync(new URL(`../app/admin/${name}`, import.meta.url), "utf8");

test("反馈默认项与非法值不写入查询参数，避免后端 422", () => {
  // 默认 all 与空串都被剔除。
  assert.deepEqual(normalizeFeedbackFilter({ category: "all", status: "all" }), {});
  assert.deepEqual(normalizeFeedbackFilter({ category: "", status: "" }), {});
  assert.deepEqual(normalizeFeedbackFilter({ category: null, status: null }), {});
  // 非法值同样剔除，不冒充有效筛选。
  assert.deepEqual(normalizeFeedbackFilter({ category: "bogus", status: "unknown" }), {});
  // 空搜索不写入。
  assert.deepEqual(normalizeFeedbackFilter({ q: "   " }), {});
});

test("反馈有效筛选被正确保留", () => {
  assert.deepEqual(normalizeFeedbackFilter({ q: " 功能 ", category: "feature" }),
    { q: "功能", category: "feature" });
  assert.deepEqual(normalizeFeedbackFilter({ status: "pending", page: "2" }),
    { status: "pending", page: 2 });
  assert.deepEqual(normalizeFeedbackFilter({ category: "problem", status: "resolved", page: 3 }),
    { category: "problem", status: "resolved", page: 3 });
});

test("从旧 URL 读取时剔除 all 并规范化分页", () => {
  assert.deepEqual(readFeedbackFilter("category=all&status=all"), {});
  assert.deepEqual(readFeedbackFilter("category=feature&status=all&page=1"),
    { category: "feature", page: 1 });
  assert.deepEqual(readFeedbackFilter("q=abc&category=other&status=processing&page=4"),
    { q: "abc", category: "other", status: "processing", page: 4 });
  // 旧链接中的非法值与缺页归一。
  assert.deepEqual(readFeedbackFilter("category=all&page=0"), {});
});

test("查询串构建只带有效筛选，all 不出现", () => {
  assert.equal(buildFeedbackQuery(normalizeFeedbackFilter({ category: "all", status: "all" })), "");
  const query = buildFeedbackQuery({ q: "a", category: "feature", status: "pending", page: 2 });
  assert.ok(query.includes("q=a"));
  assert.ok(query.includes("category=feature"));
  assert.ok(query.includes("status=pending"));
  assert.ok(query.includes("page=2"));
  assert.equal(query.includes("all"), false);
});

test("反馈页用规范化筛选构造请求与导航 URL", () => {
  const feedback = feature("feedback.tsx");
  // 请求 URL 由规范化后的筛选构建，不直接透传原始 params。
  assert.ok(feedback.includes("readFeedbackFilter(params.toString())"));
  assert.ok(feedback.includes("buildFeedbackQuery(filter)"));
  // 提交与分页都走规范化，不回传 all。
  assert.ok(feedback.includes("normalizeFeedbackFilter(next)"));
  assert.ok(feedback.includes("buildFeedbackQuery({ ...filter, page })"));
  // 不再直接拼接原始 params 到接口。
  assert.equal(feedback.includes("/site/admin/suggestions?${new URLSearchParams"), false);
});

test("用户、反馈、公告、站点设置页面只做装配，业务实现归账号和站点", () => {
  const users = page("users/page.tsx");
  const userDetail = page("users/[id]/page.tsx");
  const feedback = page("feedback/page.tsx");
  const announcements = page("announcements/page.tsx");
  const settings = page("settings/page.tsx");

  assert.ok(users.includes("AdminUsersListContent"));
  assert.ok(userDetail.includes("AdminUserDetailContent"));
  assert.ok(feedback.includes("AdminFeedbackContent"));
  assert.ok(announcements.includes("AdminAnnouncementsContent"));
  assert.ok(settings.includes("AdminSiteSettingsContent"));

  // 用户详情在更深一层，使用四层相对路径。
  assert.ok(userDetail.includes("../../../../features/auth/users/user-detail"));

  // app 层不内联业务实现。
  for (const [name, source] of [["用户列表", users], ["用户详情", userDetail], ["反馈", feedback], ["公告", announcements], ["站点设置", settings]]) {
    assert.equal(source.includes("useAdminResource"), false, `${name}页面不应内联数据加载`);
  }
});

test("用户详情保留存储、额度和模型偏好，不再有逐用户模型授权", () => {
  const detail = feature("user-detail.tsx");
  for (const section of ["账号", "账号操作", "存储与下载", "额度与倍率", "模型与计费设置"]) {
    assert.ok(detail.includes(section), `用户详情应有${section}分区`);
  }
  // 复用既有能力，不重复实现。
  assert.ok(detail.includes("StoragePanel"));
  assert.ok(detail.includes("UserCredits"));
  for (const source of [detail, feature("api.ts"), feature("user-model-preferences.ts"), feature("admin-people.css")]) {
    assert.doesNotMatch(source, /模型授权|已授权模型|授权线路|白名单|available_models|allowed_models|allowed_model_ids|grantedLines|admin-whitelist|admin-model-candidate/);
  }
  assert.doesNotMatch(detail, /type="checkbox"|\/site\/admin\/llm-providers/);
});

test("默认模型候选来自专用入口，倍率不受候选加载或空列表影响", () => {
  const detail = feature("user-detail.tsx");
  assert.equal(defaultModelOptionsPath("account/1"), "/site/admin/users/account%2F1/model-policy/default-models");
  assert.match(detail, /defaultModelOptionsPath\(user\.data\.id\)/);
  assert.match(detail, /options\.map\(\(model\).*value=\{model\.id\}/);
  assert.match(detail, /<option value=\{policy\.default_model\}>/);
  assert.match(detail, /disabled=\{policyBusy \|\| !payload\}/);
  assert.match(detail, /站点当前没有可设为默认的对话模型/);
});

test("用户详情统一倍率表达，百分比与小数倍率并存", () => {
  const detail = feature("user-detail.tsx");
  // 同时显示 x 与百分比，数字等宽避免跳动。
  assert.match(detail, /\.toFixed\(2\)\}x/);
  assert.ok(detail.includes("即 {savedPolicy?.billing_multiplier_percent ?? 100}%"));
  assert.ok(detail.includes("消费倍率（百分比）"));
  assert.match(detail, /min=\{1\}/);
  assert.match(detail, /max=\{10000\}/);
  assert.match(detail, /约 \{multiplierX\.toFixed\(2\)\}x/);
});

test("只改倍率时首次可保存；已有但不再可选的默认模型不会被重提或清空", () => {
  const empty = { default_model: null, billing_multiplier_percent: 100, version: 0 };
  const unavailable = { ...empty, default_model: "unavailable-model", version: 12 };
  for (const policy of [empty, unavailable]) {
    const draft = preferenceDraft(policy);
    assert.equal(preferenceUpdate(policy, draft), null);
    assert.deepEqual(preferenceUpdate(policy, { ...draft, multiplierPercent: "125" }),
      { version: policy.version, billing_multiplier_percent: 125 });
  }
  for (const value of ["", "0", "10001", "1e2", "100.5", "-2"]) assert.equal(validMultiplier(value), false);
  for (const value of ["1", "100", "10000"]) assert.equal(validMultiplier(value), true);
});

test("账号偏好 PUT 只发送修改过的字段；响应与详情回读一致，清空是显式 null", async (t) => {
  let stored = { default_model: null, billing_multiplier_percent: 100, version: 0 };
  const fetchMock = t.mock.method(globalThis, "fetch", async (_url, init) => {
    if (init.method === "PUT") {
      stored = { ...stored, ...JSON.parse(init.body), version: stored.version + 1 };
    }
    return Response.json({ id: "user-1", model_policy: stored });
  });
  globalThis.window = { setTimeout, clearTimeout };
  try {
    const account = await getUser("user-1");
    const saved = await saveUserModelPolicy("user-1", preferenceUpdate(account.model_policy,
      { defaultModel: "standard-model", multiplierPercent: "125" }));
    assert.deepEqual(preferenceDraft(saved.model_policy), { defaultModel: "standard-model", multiplierPercent: "125" });
    assert.deepEqual((await getUser("user-1")).model_policy, saved.model_policy);
    const removed = await saveUserModelPolicy("user-1", preferenceUpdate(saved.model_policy,
      { ...preferenceDraft(saved.model_policy), defaultModel: "" }));
    assert.deepEqual(removed.model_policy, { default_model: null, billing_multiplier_percent: 125, version: 2 });
    assert.deepEqual((await getUser("user-1")).model_policy, removed.model_policy);
    const multiplierOnly = await saveUserModelPolicy("user-1", preferenceUpdate(removed.model_policy,
      { ...preferenceDraft(removed.model_policy), multiplierPercent: "140" }));
    assert.deepEqual(multiplierOnly.model_policy, { default_model: null, billing_multiplier_percent: 140, version: 3 });
    assert.deepEqual((await getUser("user-1")).model_policy, multiplierOnly.model_policy);

    // 在请求层外断言，避免把测试断言包装成网络错误；完整 URL 保留配置中的 API 路径前缀。
    const detailUrl = `${process.env.NEXT_PUBLIC_API_URL}/site/admin/users/user-1`;
    const updateUrl = `${detailUrl}/model-policy`;
    assert.deepEqual(fetchMock.mock.calls.map(({ arguments: [url, init] }) => ({
      url, method: init.method ?? "GET", body: init.body === undefined ? undefined : JSON.parse(init.body),
    })), [
      { url: detailUrl, method: "GET", body: undefined },
      { url: updateUrl, method: "PUT", body: { version: 0, default_model: "standard-model", billing_multiplier_percent: 125 } },
      { url: detailUrl, method: "GET", body: undefined },
      { url: updateUrl, method: "PUT", body: { version: 1, default_model: null } },
      { url: detailUrl, method: "GET", body: undefined },
      { url: updateUrl, method: "PUT", body: { version: 2, billing_multiplier_percent: 140 } },
      { url: detailUrl, method: "GET", body: undefined },
    ]);
  } finally {
    delete globalThis.window;
  }
});

test("用户详情的破坏性操作都有确认弹窗，且提交携带真实载荷", () => {
  const detail = feature("user-detail.tsx");
  assert.ok(detail.includes("停用账号"));
  assert.ok(detail.includes("恢复账号"));
  assert.ok(detail.includes("撤销所有会话"));
  assert.ok(detail.includes("重发验证邮件"));
  // 操作通过确认弹窗执行，而不是直接提交。
  assert.ok(detail.includes('restoreFocusSelector={`#admin-user-${operation}`}'));
  // 停用原因可选项与后端一致。
  assert.ok(detail.includes("support_review"));
  assert.ok(detail.includes("abuse"));
  assert.ok(detail.includes("security"));
  // 操作失败保留错误，不伪装成功。
  assert.ok(detail.includes("setActionError"));
});

test("用户策略保存携带读到的版本，未保存状态明确", () => {
  const detail = feature("user-detail.tsx");
  assert.match(detail, /setDraft\(preferenceDraft\(saved\.model_policy\)\)/);
  assert.match(detail, /setDraft\(preferenceDraft\(initialPolicy\)\)/);
  assert.ok(detail.includes("有未保存的修改"));
  assert.ok(detail.includes("放弃修改"));
  // 未保存拦截交给后台壳体，页面不另加确认弹窗。
  assert.ok(detail.includes("useAdminChanges"));
  // 只上报状态，页面自身不渲染拦截边界。
  assert.equal(/<AdminChangesBoundary/.test(detail), false);
});

test("公告独立路由拥有预览、发布与撤回，正文按普通文本渲染", () => {
  const announcements = feature("announcements.tsx");
  assert.ok(announcements.includes("保存并发布"));
  assert.ok(announcements.includes("撤回发布"));
  assert.ok(announcements.includes("未发布（仅管理员可见）"));
  assert.match(announcements, /className="announcement-preview-body">\{draft\.body\}/);
  assert.doesNotMatch(announcements, /dangerouslySetInnerHTML/);
  assert.ok(announcements.includes("保存并撤回发布"));
  assert.ok(announcements.includes("announcement-preview"));
  // 发布开关决定是否展示。
  assert.match(announcements, /required=\{form\.published\}/);
});

test("公告与站点设置共享资源时回传完整对象并携带版本，防并发覆盖", () => {
  const announcements = feature("announcements.tsx");
  const settings = feature("site-settings.tsx");
  const api = feature("api.ts");

  // 两页都回传读取到的完整对象，只改动本页拥有的字段。
  for (const source of [announcements, settings]) {
    assert.ok(source.includes("announcement_title:"), "应回传公告标题原值");
    assert.ok(source.includes("announcement_body:"), "应回传公告正文原值");
    assert.ok(source.includes("announcement_published:"), "应回传公告发布原值");
    assert.ok(source.includes("version: config.version"), "应携带读取版本");
  }
  // 409 时提示重新加载，不静默覆盖。
  assert.ok(announcements.includes("站点设置或公告已被更新，重新加载会放弃本页修改"));
  assert.ok(settings.includes("站点设置或公告已被更新，重新加载会放弃本页修改"));
  // 写载荷类型不含服务端维护的修订号与时间，避免提交无效字段。
  assert.ok(api.includes("SiteSettingsWrite"));
  assert.equal(api.includes("announcement_revision: number;\n  version"), false);
});

test("站点设置页不再编辑公告，只维护赠送与联系方式", () => {
  const settings = feature("site-settings.tsx");
  assert.ok(settings.includes("注册赠送"));
  assert.ok(settings.includes("管理员联系方式"));
  // 公告编辑已拆分，本页不再出现公告表单字段。
  assert.equal(settings.includes("公告标题"), false);
  assert.equal(settings.includes("公告正文"), false);
  assert.equal(settings.includes("发布到工作台"), false);
});

test("反馈列表筛选写入 URL，详情保存携带版本并保留草稿", () => {
  const feedback = feature("feedback.tsx");
  assert.ok(feedback.includes("/site/admin/suggestions"));
  // 搜索、类型、状态筛选都写入查询串，刷新可恢复。
  assert.ok(feedback.includes("buildFeedbackQuery(normalizeFeedbackFilter(next))"));
  assert.match(feedback, /onChange=\{category => applyFilter/);
  assert.match(feedback, /onChange=\{status => applyFilter/);
  // 详情保存携带版本，409 时给出重新加载入口。
  assert.match(feedback, /saveFeedback\(id, \{/);
  assert.ok(feedback.includes("version: value.version"));
  assert.ok(feedback.includes("放弃修改并重新加载"));
  // 未保存关闭有确认。
  assert.match(feedback, /useAdminChanges\(dirty,\s*busy\)/);
  assert.ok(feedback.includes("useAdminNavigate()"));
  assert.ok(feedback.includes("/admin/users/${value.user_id}"));
  // 展示站点管理员联系方式。
  assert.ok(feedback.includes("/site/contact"));
});

test("列表搜索复用 SearchInput 受控用法，不使用 defaultValue", () => {
  for (const [name, source] of [
    ["用户列表", feature("users-list.tsx")],
    ["反馈", feature("feedback.tsx")],
  ]) {
    assert.ok(source.includes("SearchInput"), `${name}应复用 SearchInput`);
    // 只检查 SearchInput 自身的 JSX，select 的 defaultValue 是正确用法。
    const searchBlock = source.slice(source.indexOf("<SearchInput"), source.indexOf("/>", source.indexOf("<SearchInput")));
    assert.equal(searchBlock.includes("defaultValue"), false, `${name}的 SearchInput 不应使用 defaultValue`);
    assert.match(source, /value=\{search\}/);
    assert.match(source, /onChange=\{\(event\) => setSearch\(event\.target\.value\)\}/);
    // SearchInput 自带 label，外层不得再用 <label> 嵌套包裹，避免窄屏下输入宽度塌缩为 0。
    const wrap = source.slice(source.lastIndexOf("<SearchInput") - 120, source.indexOf("<SearchInput"));
    assert.match(wrap, /<div className="admin-people-field"/, `${name}外层应使用字段容器，不能嵌套 label`);
    assert.equal(/<label>[\s\S]*?<SearchInput/.test(source), false, `${name}不得用 label 包裹 SearchInput`);
  }
});
