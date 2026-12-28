// 模型中心（task-96）的展示用纯函数。
//
// 类型与数据访问统一来自 `frontend/lib/unified-models`，本文件只放界面需要的
// 中文文案与展示排序，不重复定义 DTO，也不在此做任何写操作。
//
// 产品边界（docs/admin-model-api.md、docs/ui-ux-spec.md）：
// - 就绪是**站点级**判定，来自后端按实际线路、能力配置、凭据与售价计算，
//   界面不自行推断「能调用」，也不把线路成本存在当作已开放。
// - 状态除颜色外必须带文字表达，原因码统一翻译成可执行的中文提示。

import type { ModelCapability, ModelLine, ModelReadiness, ReadinessFilter, ReadinessStatus } from "../../../lib/unified-models/types";

export type { ModelCapability, ModelLine, ModelReadiness, ReadinessFilter, ReadinessStatus };

/** 就绪筛选项。`attention` 对应「需关注」，匹配 partial 与 blocked。 */
export const READINESS_FILTERS: { value: ReadinessFilter; label: string }[] = [
  { value: "ready", label: "已开放" },
  { value: "partial", label: "部分就绪" },
  { value: "blocked", label: "未就绪" },
  { value: "attention", label: "需关注" },
];

/**
 * 就绪状态的中文文案。
 *
 * Args:
 *   status: 站点级就绪状态。
 */
export function readinessLabel(status: ReadinessStatus) {
  if (status === "ready") return "已开放";
  if (status === "partial") return "部分就绪";
  return "未就绪";
}

/**
 * 原因码的可执行中文提示。
 *
 * 文案说明管理员能采取的动作，不暴露供应商凭据或内部配置细节。
 *
 * Args:
 *   reason: 后端原因码；`null` 表示该项已就绪。
 *
 * Returns:
 *   可直接展示的中文提示；就绪时返回「—」。
 */
export function reasonText(reason: string | null | undefined) {
  if (!reason) return "—";
  switch (reason) {
    case "no_line":
      return "无现役关联线路，先绑定供应商线路。";
    case "capability_unconfigured":
      return "未声明能力或缺必要配置，先在模型设置补全能力。";
    case "line_disabled":
      return "关联线路已停用，重新启用线路。";
    case "connection_disabled":
      return "所属供应商已停用，先启用供应商。";
    case "service_not_ready":
      return "凭据或上游地址、模型不可用，先在供应商侧修复连接。";
    case "not_published":
      return "线路未发布，先发布线路。";
    case "pricing_unconfigured":
      return "缺少价格（含未报价的图片规格），先到价格与成本补全。";
    default:
      return reason;
  }
}

/**
 * 列表行的就绪文案：就绪直接给状态，否则说明还有几项能力未就绪。
 *
 * Args:
 *   readiness: 该行的就绪摘要。
 */
export function readinessSummaryText(readiness: ModelReadiness | null | undefined) {
  if (!readiness) return "待判定";
  if (readiness.status === "ready") return "已开放";
  if (readiness.status === "blocked") return "未就绪";
  const pending = readiness.capabilities.filter((item) => item.status !== "ready").length;
  return `部分就绪（${pending} 项待处理）`;
}

/**
 * 按优先级降序、ID 升序排列线路。
 *
 * 后端已按该顺序返回，这里保留一次显式排序，保证界面顺序与契约一致、
 * 不依赖接口的实现细节。
 *
 * Args:
 *   lines: 后端返回的线路。
 */
export function orderLines(lines: ModelLine[]) {
  return [...lines].sort((a, b) => b.priority - a.priority || a.mapping_id.localeCompare(b.mapping_id));
}

/** 线路是否整体存在阻断项。 */
export function lineHasBlock(line: ModelLine) {
  return line.capabilities.some((item) => item.reason !== null);
}

export function linePublicationLabel(line: ModelLine) {
  if (line.published) return "已发布";
  return line.capabilities.length && line.capabilities.every(({ capability }) =>
    capability === "embedding" || capability === "rerank") ? "站点检索" : "未发布";
}
