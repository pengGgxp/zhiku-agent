"use client";

// 消费记录页：仅装配内容组件，业务实现位于 features/admin-operations。
import { ConsumptionBoard } from "../../../features/billing/usage/consumption-board";

export default function ConsumptionPage() {
  return <ConsumptionBoard />;
}
