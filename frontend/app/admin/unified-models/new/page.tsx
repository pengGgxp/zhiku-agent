"use client";

// 手工添加标准模型复用设置表单。
// 这里接入列表与表单共用的样式表（`/new` 不在 `[id]` 布局内，需自行加载）。

import { ModelSettingsBoard } from "../../../../features/models/catalog/model-settings-board";
import "../../../../features/models/unified-models.css";

export default function NewUnifiedModelPage() {
  return <ModelSettingsBoard id="new" />;
}
