"use client";

// 新增标准模型装配（task-96）：复用设置区组件，创建成功后跳到新模型概览。
// 这里接入列表与表单共用的样式表（`/new` 不在 `[id]` 布局内，需自行加载）。

import { ModelSettingsBoard } from "../../../../features/admin-models/model-settings-board";
import "../unified-models.css";

export default function NewUnifiedModelPage() {
  return <ModelSettingsBoard id="new" />;
}
