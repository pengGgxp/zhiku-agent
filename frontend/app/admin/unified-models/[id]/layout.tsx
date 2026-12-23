"use client";

// 标准模型详情框架装配（task-96）：标题与五分区导航由业务组件统一提供。
//
// 这里同时接入列表与表单共用的样式表：概览、供应线路、设置、用量、价格五个分区
// 复用同一套表格与表单规格，由布局统一加载，子页不再各自引入。

import { UnifiedModelDetailFrame } from "../../../../features/models/catalog/detail-frame";
import type { ReactNode } from "react";
import "../../../../features/models/unified-models.css";

export default function UnifiedModelLayout({ children }: { children: ReactNode }) {
  return <UnifiedModelDetailFrame>{children}</UnifiedModelDetailFrame>;
}
