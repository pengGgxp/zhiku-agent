# 后台壳体公共样式与控件（task-95）

壳体已落地，后续后台页面（模型中心、价格与成本、供应商与线路、概览与用量、用户与运营、
系统管理、能力资源）直接复用本文件的类名与 `admin-ui.tsx` 的控件，不要再各自发明一套。

## 1. 导航：只有一处定义

`frontend/features/admin-shell/navigation.ts` 是后台导航的唯一事实来源。

- `ADMIN_NAV_GROUPS`：六个分组（概览 / 模型服务 / 用户与运营 / 计费支付 / 能力资源 / 系统管理）与目标路由。
- `resolveActiveHref(pathname)`：选中态判定，**最具体匹配优先**，整屏只返回一个 `href`。
- `resolveActiveGroup(pathname)`：当前分组标题。
- `LEGACY_NAV_ORIGIN`：旧入口归属映射（`/admin/models` → 供应商、`/admin/pricing` → 平台计费、
  `/admin/unified-models/search-defaults` → 默认模型）。

新增或调整入口时改这个文件并同步 `frontend/tests/admin-shell.test.mjs`，不要在组件里硬编码导航数组。

**不要做的事**：不在内容区再铺一套顶部页签（原型演示用的页签不属于产品）；不把旧入口作为
第二套可编辑页面加入导航；计费支付分组只保留「平台计费」一个定价入口。

## 2. 壳体类名（`frontend/app/admin/admin.css`）

| 类名 | 用途 |
| --- | --- |
| `.admin-shell` | 壳体根；`data-drawer-open="true|false"` 表达抽屉开合 |
| `.admin-sidebar` / `.admin-sidebar-wrap` | 侧栏与窄屏抽屉容器（窄屏 `position: fixed`，收起时 `visibility: hidden`，不可被 Tab 聚焦） |
| `.admin-nav-group` / `.admin-nav-title` | 导航分组与分组标题 |
| `.navigation-item` | 导航项（全局 `styles.css` 提供外观，`aria-current="page"` 为选中态） |
| `.admin-mobile-bar` / `.admin-mobile-title` | 仅窄屏显示的顶栏与当前分组/页面名 |
| `.admin-drawer-trigger` / `.admin-drawer-close` / `.admin-drawer-scrim` | 汉堡按钮、抽屉关闭按钮、遮罩 |
| `.admin-skip-link` | 「跳到主要内容」，聚焦时出现 |
| `.admin-main` | 主内容区，`id="admin-main"`、`tabindex="-1"` |

## 3. 页面骨架用现有控件（`frontend/app/admin/admin-ui.tsx`）

- `AdminHeading title=…`：页面标题区，右侧放该页唯一主操作。
- `AdminLoad error loading retry`：统一的错误 + 重试 + 骨架加载容器。
- `Pagination`、`CreditSummary`、`useAdminResource`：分页、指标与只读数据加载。
- 空态用 `.admin-empty`，状态标签用 `.admin-status`（危险态 `data-danger="true"`）。

## 4. 未保存拦截与忙碌态

页面有编辑草稿或正在提交时调用 `useAdminChanges(dirty, busy)`，壳体已用
`AdminChangesBoundary guardHistory` 包裹，自动接管：

- 点站内链接离开 → 顶部内联确认条（继续编辑 / 放弃修改），不丢草稿；
- 浏览器前进后退 → 同文档 `popstate` 守卫；
- 关闭标签页 → `beforeunload` 提示。

页面自己**不要**再加一层确认弹窗，也不要绕过它直接 `router.push`。

## 5. 尺寸与状态约定

- 表单控件高 `--form-control-height`（40px）；窄屏或触屏 `--form-touch-height`（44px），
  壳体已在 `@media (max-width: 760px)` 内为标题区按钮、抽屉按钮、表格操作等补齐 44px。
- 断点：760px 以下切抽屉；概览指标在窄屏两列堆叠。
- 颜色只用现有 Token（`--brand`、`--surface`、`--line`、`--success`、`--warning`、`--danger` 等），
  状态除颜色外必须有文字或图标。
- 表格在窄屏用 `.admin-table-wrap` 局部横向滚动，或按列重排；页面本身不得出现横向溢出。

## 6. 键盘要求（壳体已实现，页面需保持）

- 导航项支持 `ArrowUp/Down/Home/End` 走查、`Enter` 激活；
- 抽屉可用 `Enter` 打开、`Escape` 关闭，关闭后焦点回到汉堡按钮；
- 新增交互控件时保证可见焦点环，不移除 `outline`。
