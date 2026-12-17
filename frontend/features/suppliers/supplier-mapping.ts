// 映射草稿与提交载荷：纯函数，便于单测。
//
// 映射写接口是整体覆盖语义：未随请求提交的思考配置会被写成默认值，
// 因此编辑必须先把读到的值原样带回，界面只改管理员实际编辑的字段。
//
// 图片与向量能力的必填配置在这里显式建模：
// - 图片：协议、启用的生成/编辑、规格矩阵与默认规格（后端要求默认规格已开放）；
// - 向量：空间版本与维度，两者缺一后端都会把该能力判为未配置。

import type { ChatProtocol, ImageConfig, ThinkingConfig } from "../../app/model-types";
import { emptyImageConfig } from "../../app/model-types";
import { validMultiplier } from "../models/unified-types";
import type { SupplierMapping } from "./supplier-types";

/** 映射编辑草稿：全部为界面可编辑字段的字符串/枚举表示。 */
export type MappingDraft = {
  name: string;
  model: string;
  enabled: boolean;
  published: boolean;
  priority: string;
  /** 成本倍率覆盖；空串表示继承连接默认。 */
  multiplier: string;
  /** 收窄后的能力；空数组表示继承标准模型能力。 */
  capabilities: string[];
  context_capacity: string;
  max_output_tokens: string;
  /** 图片能力的传输配置；价格不在这里维护。 */
  image_config: ImageConfig;
  /** 向量空间版本；空串表示未设置。 */
  embedding_revision: string;
  /** 向量维度；空串表示未设置。 */
  embedding_dimension: string;
};

/** 读回字段，按原样回写，避免被覆盖成默认值。 */
export type MappingReadback = {
  connection_id: string;
  /** 写入时用于并发校验的连接版本，必须取自服务端读回值。 */
  connection_version: number;
  model_id: string;
  chat_protocol: ChatProtocol;
  supports_chat: boolean;
  supports_images: boolean;
  /** 思考能力没有编辑入口，必须原样回写。 */
  thinking: ThinkingConfig;
};

/** 由服务端映射构造编辑草稿。 */
export function draftOf(mapping: SupplierMapping): MappingDraft {
  return {
    name: mapping.name,
    model: mapping.model,
    enabled: mapping.enabled,
    published: mapping.published,
    priority: String(mapping.priority ?? 100),
    multiplier: mapping.multiplier_override ?? "",
    capabilities: [...(mapping.capabilities ?? [])],
    context_capacity: mapping.context_capacity === null || mapping.context_capacity === undefined
      ? "" : String(mapping.context_capacity),
    max_output_tokens: mapping.max_output_tokens === null || mapping.max_output_tokens === undefined
      ? "" : String(mapping.max_output_tokens),
    image_config: {
      ...emptyImageConfig,
      ...mapping.image_config,
      // 旧价格字段仅为迁移兼容，界面不再维护，写回时清除以免重复计价。
      specs: (mapping.image_config?.specs ?? []).map((spec) => ({
        operation: spec.operation, size: spec.size, quality: spec.quality,
        credits_per_image: null, cost_per_image: null,
      })),
    },
    embedding_revision: mapping.embedding_revision ?? "",
    embedding_dimension: mapping.embedding_dimension === null || mapping.embedding_dimension === undefined
      ? "" : String(mapping.embedding_dimension),
  };
}

/** 映射能力最终生效的集合：留空即继承标准模型。 */
export function effectiveCapabilities(draft: Pick<MappingDraft, "capabilities">, catalogCapabilities: string[]) {
  return draft.capabilities.length ? draft.capabilities : catalogCapabilities;
}

/**
 * 图片配置的必填校验。
 *
 * 后端在启用映射时要求图片能力有对应协议配置；这里提前把不可提交的状态说明清楚。
 *
 * Args:
 *   config: 图片配置草稿。
 *
 * Returns:
 *   首条错误；空串表示可用。
 */
export function imageConfigError(config: ImageConfig) {
  if (!config.generate && !config.edit) return "";
  const keys = config.specs.map((spec) => `${spec.operation}|${spec.size}|${spec.quality}`);
  if (new Set(keys).size !== keys.length) return "图片规格重复，请移除重复项";
  if (config.specs.some((spec) => !/^[A-Za-z0-9_:.-]{1,40}$/.test(spec.size)
    || !/^[A-Za-z0-9_.-]{1,40}$/.test(spec.quality))) return "请检查图片尺寸与质量格式";
  if (config.protocol === "responses" && !config.image_model) return "Responses 生图需要填写图片工具模型";
  if (config.protocol !== "openai_images" && config.max_count !== 1) return "原生图片协议每次只能生成一张";
  for (const operation of ["generate", "edit"] as const) {
    if (!config[operation]) continue;
    const choice = config.defaults?.[operation] ?? { size: config.default_size, quality: config.default_quality };
    if (!config.specs.some((spec) => spec.operation === operation
      && spec.size === choice.size && spec.quality === choice.quality)) {
      return "请为每个已启用的图片操作选择一个已开放的默认规格";
    }
  }
  return "";
}

/**
 * 校验草稿。
 *
 * Args:
 *   draft: 编辑草稿。
 *   catalogCapabilities: 绑定标准模型的能力集合，用于收窄校验。
 *
 * Returns:
 *   首条错误信息；空串表示可以提交。
 */
export function draftError(draft: MappingDraft, catalogCapabilities: string[]) {
  if (!draft.name.trim()) return "请填写显示名称";
  if (!draft.model.trim()) return "请填写上游模型名";
  if (!/^-?\d+$/.test(draft.priority.trim())) return "优先级须为整数";
  const priority = Number(draft.priority);
  if (priority < -100000 || priority > 100000) return "优先级须在 −100000 到 100000 之间";
  if (draft.multiplier.trim() && !validMultiplier(draft.multiplier.trim())) {
    return "成本倍率须为 0–1000，最多四位小数";
  }
  if (draft.capabilities.some((capability) => !catalogCapabilities.includes(capability))) {
    return "映射能力不能超出所选标准模型的能力范围";
  }
  // 启用了图片能力就必须能真实调用：协议与默认规格必须有确定值。
  const capabilities = effectiveCapabilities(draft, catalogCapabilities);
  if (capabilities.some((capability) => capability.startsWith("image_"))) {
    if (!draft.image_config.generate && !draft.image_config.edit) {
      return "标准模型包含图片能力，请至少启用图片生成或图片编辑";
    }
    for (const [capability, operation] of [["image_generation", "generate"], ["image_edit", "edit"]] as const) {
      if (capabilities.includes(capability) && !draft.image_config[operation]) {
        return `标准模型包含${capability === "image_generation" ? "图片生成" : "图片编辑"}能力，请在图片配置中启用`;
      }
    }
    // 逐项确认能力都已开放后，再校验协议与默认规格细节。
    const imageError = imageConfigError(draft.image_config);
    if (imageError) return imageError;
  }
  // 向量空间只在两个值都填写时才生效；缺少任一项时后端会判定
  // 该映射暂不提供向量化能力（保留现状），因此这里只做格式校验，
  // 不强制填写，避免只为保存倍率而被迫编造空间版本。
  if ((draft.embedding_revision.trim() !== "") !== (draft.embedding_dimension.trim() !== "")) {
    return "空间版本与向量维度需同时填写或同时留空；留空表示暂不提供向量化";
  }
  if (capabilities.includes("embedding")) {
    if (draft.embedding_revision.trim() || draft.embedding_dimension.trim()) {
      if (!/^\d+$/.test(draft.embedding_dimension.trim())) return "向量维度须为正整数";
      const dimension = Number(draft.embedding_dimension);
      if (dimension < 1 || dimension > 65536) return "向量维度须在 1 到 65536 之间";
    }
  }
  const capacity = capacityValue(draft.context_capacity);
  const output = capacityValue(draft.max_output_tokens);
  if (capacity.error) return `上下文容量：${capacity.error}`;
  if (output.error) return `最大输出：${output.error}`;
  if ((capacity.value === null) !== (output.value === null)) return "请同时填写或同时清空上下文容量与最大输出";
  if (capacity.value !== null && output.value !== null && output.value >= capacity.value * 0.95) {
    return "最大输出须小于上下文容量减去 5% 安全余量";
  }
  return "";
}

/**
 * 容量字段：空串表示未设置（null），否则必须是范围内的整数。
 *
 * Args:
 *   text: 输入文本。
 */
export function capacityValue(text: string): { value: number | null; error?: string } {
  const trimmed = text.trim();
  if (!trimmed) return { value: null };
  if (!/^\d+$/.test(trimmed)) return { value: null, error: "须为正整数" };
  return { value: Number(trimmed) };
}

/**
 * 生成提交载荷。
 *
 * Args:
 *   draft: 已校验的草稿。
 *   readback: 读回的不可编辑字段。
 *   version: 映射版本。
 *
 * Returns:
 *   可直接发送的完整写请求。
 */
export function mappingPayload(draft: MappingDraft, readback: MappingReadback, version: number) {
  const text = draft.multiplier.trim();
  // 管理员显式填写过空间版本或维度时才携带这两个字段，
  // 全程留空表示“沿用现状”，不去改写其它配置。
  const embedding = draft.embedding_revision.trim() || draft.embedding_dimension.trim();
  return {
    connection_id: readback.connection_id,
    connection_version: readback.connection_version,
    model_id: readback.model_id,
    name: draft.name.trim(),
    model: draft.model.trim(),
    enabled: draft.enabled,
    published: draft.published,
    priority: Number(draft.priority),
    // 空串表示继承连接默认，显式传 null 才能清除已有覆盖。
    multiplier_override: text ? text : null,
    // 空数组表示继承标准模型能力。
    capabilities: draft.capabilities.length ? [...draft.capabilities].sort() : null,
    chat_protocol: readback.chat_protocol,
    supports_chat: readback.supports_chat,
    supports_images: readback.supports_images,
    image_config: draft.image_config,
    thinking: readback.thinking,
    // 未涉及向量能力时不发送，避免改写其它映射配置。
    ...(embedding ? {
      embedding_revision: draft.embedding_revision.trim() || null,
      embedding_dimension: draft.embedding_dimension.trim() ? Number(draft.embedding_dimension.trim()) : null,
    } : {}),
    context_capacity: capacityValue(draft.context_capacity).value,
    max_output_tokens: capacityValue(draft.max_output_tokens).value,
    version,
  };
}

/**
 * 从服务端映射取出需要原样回写的字段。
 *
 * 思考配置在写请求中是整体覆盖，传 undefined 会被重置，
 * 因此必须给出确定的默认结构而不是省略。
 *
 * Args:
 *   mapping: 服务端映射。
 */
export function readbackOf(mapping: SupplierMapping): MappingReadback {
  return {
    connection_id: mapping.connection_id,
    connection_version: mapping.connection_version,
    model_id: mapping.model_id,
    chat_protocol: (mapping.chat_protocol ?? mapping.api_protocol ?? "chat_completions") as ChatProtocol,
    supports_chat: mapping.supports_chat ?? true,
    supports_images: mapping.supports_images ?? false,
    thinking: { ...emptyThinkingShape(), ...mapping.thinking },
  };
}

/** 思考配置的默认结构；单独抽出来避免把默认值散落在调用处。 */
function emptyThinkingShape(): ThinkingConfig {
  return {
    kind: "unconfigured", adapter: "none", options: [], default_option_id: null,
    budget_min: 1, budget_max: 32768, supports_tools: true, stream_only: false, always_thinking: false,
  };
}

/**
 * 映射是否可以进行付费诊断。
 *
 * 只拦截确定不可测的情况（没有任何能力）；协议与价格是否就绪
 * 由后端按实际配置判定并在结果里给出可执行的说明。
 *
 * Args:
 *   mapping: 已保存的映射；undefined 表示尚未加载。
 */
export function probeBlockedReason(mapping: SupplierMapping | undefined) {
  if (!mapping) return "映射尚未加载";
  if (!mapping.effective_capabilities?.length) return "请先为映射配置至少一项能力";
  return "";
}

/** 可测能力列表；用于诊断下拉。 */
export function probeCapabilities(mapping: SupplierMapping | undefined) {
  return mapping?.effective_capabilities ?? [];
}
