"use client";

// 模型详情「用量」明细的兼容装配入口。
//
// 业务实现统一在 features/admin-operations/model-usage-detail-board.tsx，
// 本文件仅做转发装配，避免同一区域出现两套实现，也符合「app 仅装配、业务归 features」。
// 标题与五分区导航由模型详情 layout 统一提供。

import { ModelUsageDetailBoard } from "../../../../features/admin-operations/model-usage-detail-board";

/** 模型用量明细板：转发到统一业务组件。 */
export function ModelUsageBoard({ id }: { id: string }) {
  return <ModelUsageDetailBoard id={id} />;
}
