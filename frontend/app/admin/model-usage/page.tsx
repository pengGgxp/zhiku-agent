"use client";

// 全站模型用量与成本页：仅装配内容组件，业务实现位于 features/admin-operations。
import { ModelUsageBoard } from "../../../features/admin-operations/model-usage-board";

export default function ModelUsagePage() {
  return <ModelUsageBoard />;
}
