"use client";

/**
 * 旧「模型/线路详情」路由的迁移桥。
 *
 * 基线 `/admin/models/{id}` 按**线路/映射 ID** 展示设置，并可能带 `?tab=pricing`
 * 进入价格配置。该 ID 是映射 UUID，**不能**当作标准模型 UUID或连接 ID。
 *
 * 迁移语义：
 * - 先读取该映射，确认它仍存在且可访问；已归档或失效的 ID 给出明确提示，不导向任意对象；
 * - `?tab=pricing`（旧价格深链）→ 跳转到所属**标准模型**的价格与成本页
 *   `/admin/unified-models/{model_id}/pricing`；
 * - 其余（模型设置、协议、思考、图片规格等）→ 跳转到供应商侧对应线路页
 *   `/admin/model-connections/{connection_id}/models?mapping_id={id}`，由线路编辑承载。
 */

import { useEffect, useState } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { request } from "../../../../lib/http/api";

type Mapping = {
  id: string;
  connection_id: string;
  model_id: string;
  model_name: string;
  name: string;
  model: string;
};

export default function LegacyModelDetailPage() {
  const router = useRouter();
  const { id } = useParams<{ id: string }>();
  const params_ = useSearchParams();
  const tab = params_.get("tab");
  const [state, setState] = useState<"loading" | "error" | "ready">("loading");
  const [detail, setDetail] = useState<Mapping | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!id) return;
    let alive = true;
    setState("loading"); setDetail(null); setError("");
    request<Mapping>(`/site/admin/model-mappings/${encodeURIComponent(id)}`)
      .then((data) => {
        if (!alive) return;
        setDetail(data); setState("ready");
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setError(cause instanceof Error ? cause.message : "无法定位该线路");
        setState("error");
      });
    return () => { alive = false; };
  }, [id]);

  useEffect(() => {
    if (state !== "ready" || !detail) return;
    // 旧价格深链进入所属标准模型的价格与成本；其余进入供应商线路页。
    if (tab === "pricing") router.replace(`/admin/unified-models/${encodeURIComponent(detail.model_id)}/pricing`);
    else router.replace(`/admin/model-connections/${encodeURIComponent(detail.connection_id)}/models?mapping_id=${encodeURIComponent(detail.id)}`);
  }, [state, detail, tab, router]);

  return <>
    <Link href="/admin/model-connections" className="admin-back"><ArrowLeft size={15} />供应商</Link>
    {state === "loading" && <div className="admin-skeleton" role="status" aria-label="加载中">
      <span className="auth-skeleton" /><span className="auth-skeleton" /><span className="auth-skeleton" />
    </div>}
    {state === "error" && <div className="admin-error" role="alert">
      <span>{error || "该线路不存在、已归档或当前账号无权访问，无法定位到新的管理入口。"}</span>
      <Link className="secondary" href="/admin/model-connections">返回供应商</Link>
    </div>}
  </>;
}
