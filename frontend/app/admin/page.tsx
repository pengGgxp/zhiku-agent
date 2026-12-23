"use client";

// 概览页：仅装配概览内容组件，业务实现位于 features/admin-operations。
import { AdminOverviewContent } from "../../features/billing/usage/operations-overview";

export default function AdminOverviewPage() {
  return <AdminOverviewContent />;
}
