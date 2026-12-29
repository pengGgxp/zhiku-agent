// 供应商管理（#175）的展示与技术边界文案。
//
// 本入口只维护“供应商连接 / 上游模型映射 / 成本倍率 / 能力诊断”：
// 标准模型身份与对外售价在「标准模型」「模型定价」维护，这里不出现用户售价。
// 数据访问统一走 `frontend/lib/unified-models`，本文件不重复定义接口 DTO。

import type { ModelConnection, ModelMapping } from "../../../lib/unified-models/types";
import type { ImageConfig, ThinkingConfig } from "../model-types";
import { audioLabels } from "../unified-types";
import type { ThinkingSource } from "./supplier-thinking";

/** 连接协议的中文名，按能力分组；与后端 ConnectionProtocol 一一对应。 */
export const protocolGroups = ["对话", "图片", "向量", "重排", "其他"] as const;

export const protocolOptions: { value: string; label: string; group: (typeof protocolGroups)[number] }[] = [
  { value: "chat_completions", label: "OpenAI Chat Completions", group: "对话" },
  { value: "responses", label: "OpenAI Responses", group: "对话" },
  { value: "anthropic", label: "Anthropic Messages", group: "对话" },
  { value: "gemini", label: "Gemini 原生", group: "对话" },
  { value: "openai_images", label: "OpenAI Images", group: "图片" },
  { value: "openai_responses_images", label: "Responses 原生生图", group: "图片" },
  { value: "gemini_images", label: "Gemini 原生生图", group: "图片" },
  { value: "openai_embeddings", label: "OpenAI Embeddings", group: "向量" },
  { value: "gemini_embeddings", label: "Gemini Embeddings", group: "向量" },
  { value: "openai_rerank", label: "OpenAI 兼容 Rerank", group: "重排" },
  { value: "cohere_rerank", label: "Cohere Rerank", group: "重排" },
  { value: "custom", label: "自定义兼容接口", group: "其他" },
];

export const PROTOCOL_LABELS: Record<string, string> = Object.fromEntries(
  protocolOptions.map((item) => [item.value, item.label]));

/** 协议的中文名；未知协议原样显示，便于排查自定义接入。 */
export function protocolLabel(value: string | null | undefined) {
  if (!value) return "未设置";
  return PROTOCOL_LABELS[value] ?? value;
}

export const PLATFORM_LABELS: Record<string, string> = {
  deepseek: "DeepSeek", bailian: "阿里云百炼", openai: "OpenAI",
  anthropic: "Anthropic", gemini: "Google Gemini", custom: "自定义兼容接口",
};

/** 平台的中文名；只用于管理员识别接入来源，不对用户展示。 */
export function platformLabel(value: string | null | undefined) {
  if (!value) return "自定义兼容接口";
  return PLATFORM_LABELS[value] ?? value;
}

/**
 * 映射不可用原因的中文说明。
 *
 * Args:
 *   reason: 后端 `unavailable_reason`，null 表示可用。
 */
export function mappingAvailabilityLabel(reason: string | null | undefined) {
  if (!reason) return "可用";
  return {
    model_disabled: "映射已停用",
    connection_disabled: "供应商已停用",
    service_not_ready: "连接未就绪",
    capability_unconfigured: "能力未配置",
    pricing_unconfigured: "价格待配置",
  }[reason] ?? "暂不可用";
}

/** 发现候选项的处理类型文案。 */
export function candidateActionLabel(action: string) {
  return {
    existing: "已绑定",
    match: "精确匹配",
    ambiguous: "需要人工确认",
    unmatched: "未匹配",
  }[action] ?? action;
}

/** 候选匹配来源的说明，用于人工判断能否合并同一标准模型。 */
export function matchSourceLabel(match: string) {
  return {
    confirmed_alias: "当前连接已确认的别名",
    cross_connection_alias: "其他连接的同名别名（只是线索）",
    exact_name: "标准模型标识精确匹配",
  }[match] ?? match;
}

/** 同步回执中冲突原因的中文说明，必须能让管理员知道下一步。 */
export function conflictLabel(reason: string) {
  return {
    upstream_unavailable: "上游已无此模型，只能停用或忽略",
    mapping_identity_conflict: "该上游模型 ID 已绑定其他标准模型，不可更换",
    standard_model_required: "请明确选择一个标准模型后再提交",
  }[reason] ?? "该行未能应用，请重新预览后重试";
}

/**
 * 映射的读取结果补充字段。
 *
 * 已保存的线路覆盖与服务端解析结果分别读回；不可把解析结果作为写入覆盖。
 */
export type SupplierMapping = ModelMapping & {
  api_protocol?: string;
  chat_protocol?: string;
  supports_chat?: boolean;
  /** 仅用于未声明输入模态的存量线路；不可作为覆盖写回。 */
  legacy_supports_images?: boolean;
  context_capacity?: number | null;
  max_output_tokens?: number | null;
  embedding_revision?: string | null;
  embedding_dimension?: number | null;
  platform?: string;
  model_name?: string;
  /** 图片协议配置；映射写接口为整体覆盖，编辑时需原样回写。 */
  image_config?: ImageConfig;
  inherits_image?: boolean;
  /** 原始线路覆盖；未配置表示自动。 */
  thinking?: ThinkingConfig;
  thinking_source?: ThinkingSource;
  effective_thinking?: ThinkingConfig;
  automatic_thinking?: ThinkingConfig;
  automatic_thinking_source?: ThinkingSource;
};

/** 连接列表项：`model_count` 与 `available_model_count` 可能缺省。 */
export type SupplierConnection = ModelConnection & {
  model_count?: number;
  available_model_count?: number;
};

/**
 * 成本倍率的展示文本。
 *
 * Args:
 *   override: 映射覆盖值；null 表示继承连接默认。
 *   effective: 后端算出的实际倍率。
 */
export function costMultiplierText(
  override: string | null | undefined,
  effective?: string | null,
) {
  if (override === null || override === undefined) {
    return `继承默认${effective ? `（${trimDecimal(effective)}×）` : ""}`;
  }
  return `自定义 ${trimDecimal(override)}×`;
}

/** 去掉十进制字符串多余尾零，避免 0.8000 这类显示。 */
export function trimDecimal(value: string) {
  const text = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(text) || !text.includes(".")) return text;
  return text.replace(/0+$/, "").replace(/\.$/, "");
}

/** 能力的中文名；与标准模型页面保持同一套命名。 */
export const capabilityLabels: Record<string, string> = {
  ...audioLabels,
  chat: "对话",
  image_generation: "图片生成",
  image_edit: "图片编辑",
  video_generation: "视频生成",
  video_edit: "视频编辑",
  embedding: "向量化",
  rerank: "重排",
};

/** 能力的中文名；未知能力原样返回。 */
export function capabilityLabel(value: string) {
  return capabilityLabels[value] ?? value;
}

/**
 * 旧「供应商连接详情」子页的迁移目标。
 *
 * 基线 `ConnectionDetail` 的默认页签是模型列表，只有显式 `tab=connection` 才切到连接设置，
 * `add=1` 在模型页签内进入添加流程。迁移后仍按这三种真实语义分别落地，
 * 不能把无参数也当成连接设置，否则旧深链会落到错误的编辑面。
 *
 * Args:
 *   tab: 旧 `?tab=` 值，允许 null 或数组（重复参数）。
 *   add: 旧 `?add=` 值，`"1"` 表示进入添加流程。
 *
 * Returns:
 *   `"connection"` 进连接设置；`"models"` 进上游模型列表；`"add"` 进列表并打开添加流程。
 */
export function legacyConnectionTarget(
  tab: string | string[] | null | undefined,
  add: string | string[] | null | undefined,
): "connection" | "models" | "add" {
  const first = (value: string | string[] | null | undefined) => (Array.isArray(value) ? value[0] : value);
  if (first(tab) === "connection") return "connection";
  // 无参数与 tab=models 都落在基线默认页签（模型列表）。
  return first(add) === "1" ? "add" : "models";
}

/**
 * 按迁移目标拼出新路由，集中管理路径，避免调用点各写一套。
 *
 * Args:
 *   connectionId: 旧连接 ID（不是映射 ID）。
 *   target: `legacyConnectionTarget` 的结果。
 */
export function legacyConnectionHref(
  connectionId: string,
  target: ReturnType<typeof legacyConnectionTarget>,
) {
  const id = encodeURIComponent(connectionId);
  if (target === "connection") return `/admin/model-connections/${id}`;
  if (target === "add") return `/admin/model-connections/${id}/models?add=1`;
  return `/admin/model-connections/${id}/models`;
}

/**
 * 选出可作为站点问答默认的候选线路。
 *
 * 只纳入声明了对话能力的线路，按优先级降序、名称排序，保证站点默认候选的稳定顺序。
 *
 * Args:
 *   mappings: 供应商侧全部映射。
 *
 * Returns:
 *   按优先级降序排列、具备对话能力的映射数组。
 */
export function chatDefaultCandidates<T extends { effective_capabilities?: string[] | null; priority: number; name: string }>(
  mappings: T[],
): T[] {
  return mappings
    .filter((item) => (item.effective_capabilities ?? []).includes("chat"))
    .sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name, "zh-CN"));
}
