# 后台实现索引

界面统一见 [有谱 UI/UX 规范](../../../docs/ui-ux-spec.md)。

- `navigation.ts`：导航分组、当前路由和历史入口映射；测试见 `frontend/tests/admin-shell.test.mjs`。
- `admin-ui.tsx`：标题、异步加载、分页及指标等共享控件。
- `admin-changes.tsx`：编辑草稿与离开页面的处理。
