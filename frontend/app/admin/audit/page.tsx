"use client";

// 站点审计页：仅装配内容组件，业务实现位于 features/admin-system。
import { Suspense } from "react";
import { AuditBoard } from "../../../features/admin-system/audit-board";

export default function SiteAuditPage() {
  return (
    <Suspense fallback={null}>
      <AuditBoard />
    </Suspense>
  );
}
