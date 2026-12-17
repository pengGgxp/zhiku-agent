"use client";

// 旧定价入口 `/admin/pricing` 的迁移桥。
//
// 该路由原承载供应商映射成本倍率与模型基准价的双份编辑，现按任务书归入
// 「平台计费」：跳转到平台价格模板 `/admin/pricing/template`，并提供标准模型
// 定价（`/admin/unified-models`）与公开导入的上下文入口。不保留旧 Chat 基准价写表单，
// 也不在此复制一套可编辑页面，避免同一价格出现第二个编辑入口。

import Link from "next/link";
import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight } from "lucide-react";

export default function ModelPricingPage() {
  const router = useRouter();

  // 旧 URL 直接落到平台计费，保持与导航归属一致；无脚本时下方仍给出可达入口。
  useEffect(() => { void router.replace("/admin/pricing/template"); }, [router]);

  return <section className="admin-empty" role="status">
    <p>正在打开平台计费…</p>
    <p>
      <Link className="secondary" href="/admin/pricing/template">
        平台价格 <ArrowRight size={15} />
      </Link>
    </p>
    <p>
      <Link className="secondary" href="/admin/unified-models">
        标准模型定价 <ArrowRight size={15} />
      </Link>
    </p>
    <p className="unified-comparison-note">
      模型售价与成本已统一在标准模型详情的「价格与成本」维护，此处不再提供旧基准价编辑。
    </p>
  </section>;
}
