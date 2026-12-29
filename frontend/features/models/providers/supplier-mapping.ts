// 映射草稿与提交载荷：纯函数，便于单测。
//
// 只有管理员改变思考设置时才写入该字段；解析后的配置不是线路覆盖值。
//
// 图片与向量能力的必填配置在这里显式建模：
// - 图片：协议、启用的生成/编辑、规格矩阵与默认规格（后端要求默认规格已开放）；
// - 向量：空间版本与维度，两者缺一后端都会把该能力判为未配置。

import type { ChatProtocol, ImageConfig } from "../model-types";
import { emptyImageConfig } from "../model-types";
import { validMultiplier } from "../unified-types";
import type { SupplierMapping } from "./supplier-types";
import type { ModelTechnicalParameters } from "../../../lib/unified-models";
import { limitDraftOf, lineLimitError, parseLimits, type LineLimitDraft } from "./supplier-limits";
import { automaticThinking, thinkingDraftOf, thinkingWrite, type ThinkingDraft } from "./supplier-thinking";

/** 映射编辑草稿：全部为界面可编辑字段的字符串/枚举表示。 */
export type MappingDraft = {
  audio?: ModelTechnicalParameters["audio"];
  video_protocol?: ModelTechnicalParameters["video_protocol"];
  name: string;
  model: string;
  enabled: boolean;
  published: boolean;
  priority: string;
  /** 成本倍率覆盖；空串表示继承连接默认。 */
  multiplier: string;
  /** 收窄后的能力；空数组表示继承标准模型能力。 */
  capabilities: string[];
  limits: LineLimitDraft;
  thinking: ThinkingDraft;
  /** 图片能力的传输配置；价格不在这里维护。 */
  image_config: ImageConfig;
  /** 向量空间版本；空串表示未设置。 */
  embedding_revision: string;
  /** 向量维度；空串表示未设置。 */
  embedding_dimension: string;
  embedding_protocol?: string;
  rerank_protocol?: string;
};

/** 读回字段，按原样回写，避免被覆盖成默认值。 */
export type MappingReadback = {
  connection_id: string;
  /** 写入时用于并发校验的连接版本，必须取自服务端读回值。 */
  connection_version: number;
  model_id: string;
  model?: string;
  chat_protocol?: ChatProtocol;
  supports_chat: boolean;
  /** 仅用于区分未修改、手动覆盖和恢复自动。 */
  originalThinking: ThinkingDraft;
};

/** 由服务端映射构造编辑草稿。 */
export function draftOf(mapping: SupplierMapping): MappingDraft {
  return {
    name: mapping.name,
    ...(mapping.technical_parameters?.audio && { audio: mapping.technical_parameters.audio }),
    ...(mapping.technical_parameters?.video_protocol && { video_protocol: mapping.technical_parameters.video_protocol }),
    model: mapping.model,
    enabled: mapping.enabled,
    published: mapping.published,
    priority: String(mapping.priority ?? 100),
    multiplier: mapping.multiplier_override ?? "",
    capabilities: [...(mapping.capabilities ?? [])],
    limits: limitDraftOf({
      ...mapping.technical_parameters,
      context_window: mapping.technical_parameters?.context_window ?? mapping.context_capacity,
      max_output_tokens: mapping.technical_parameters?.max_output_tokens ?? mapping.max_output_tokens,
    }),
    thinking: thinkingDraftOf(mapping),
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
    embedding_protocol: mapping.embedding_protocol ?? "",
    rerank_protocol: mapping.rerank_protocol ?? "",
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
 * 与后端 `ImageConfig.validate_specs` 保持同一口径：某个操作没有规格矩阵时，
 * 该操作按 `default_for` 的尺寸与质量执行（按张计价的旧配置），只要默认值本身
 * 合法即可保存，不能强制补一份只为通过校验的规格矩阵。有规格矩阵时必须落在
 * 已开放组合内，避免默认值指向不存在的规格。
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
    if (!/^[A-Za-z0-9_:.-]{1,40}$/.test(choice.size) || !/^[A-Za-z0-9_.-]{1,40}$/.test(choice.quality)) {
      return "请检查默认图片尺寸与质量格式";
    }
    // 没有该操作的规格矩阵时，默认值本身就是唯一的可执行规格（按张计价）。
    const rows = config.specs.filter((spec) => spec.operation === operation);
    if (!rows.length) continue;
    if (!rows.some((spec) => spec.size === choice.size && spec.quality === choice.quality)) {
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
export function draftError(draft: MappingDraft, catalogCapabilities: string[], standard: ModelTechnicalParameters = {},
  thinkingAdapter?: string) {
  if (!draft.name.trim()) return "请填写显示名称";
  if (!draft.model.trim()) return "请填写上游模型 ID";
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
  if (draft.enabled && !capabilities.length) return "请先在标准模型中选择至少一项能力";
  if (draft.enabled && capabilities.length === 1 && capabilities[0] === "embedding"
    && !draft.embedding_revision.trim() && !draft.embedding_dimension.trim()) {
    return "请填写向量空间版本和向量维度";
  }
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
  return lineLimitError(draft.limits, standard, thinkingAdapter);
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
    // 编辑时身份取自读回，不接受草稿中的上游 ID。
    model: readback.model ?? draft.model.trim(),
    enabled: draft.enabled,
    published: draft.published,
    priority: Number(draft.priority),
    // 空串表示继承连接默认，显式传 null 才能清除已有覆盖。
    multiplier_override: text ? text : null,
    embedding_protocol: draft.embedding_protocol || null,
    rerank_protocol: draft.rerank_protocol || null,
    // 空数组表示继承标准模型能力。
    capabilities: draft.capabilities.length ? [...draft.capabilities].sort() : null,
    ...(readback.chat_protocol ? { chat_protocol: readback.chat_protocol } : {}),
    supports_chat: readback.supports_chat,
    image_config: draft.image_config,
    ...thinkingWrite(draft.thinking, readback.originalThinking),
    // 未涉及向量能力时不发送，避免改写其它映射配置。
    ...(embedding ? {
      embedding_revision: draft.embedding_revision.trim() || null,
      embedding_dimension: draft.embedding_dimension.trim() ? Number(draft.embedding_dimension.trim()) : null,
    } : {}),
    technical_parameters: { ...parseLimits(draft.limits).parameters, ...(draft.audio && { audio: draft.audio }),
      ...(draft.video_protocol && { video_protocol: draft.video_protocol }) },
    version,
  };
}

/**
 * 从服务端映射取出需要原样回写的字段。
 *
 * Args:
 *   mapping: 服务端映射。
 */
export function readbackOf(mapping: SupplierMapping): MappingReadback {
  return {
    connection_id: mapping.connection_id,
    connection_version: mapping.connection_version,
    model_id: mapping.model_id,
    model: mapping.id ? mapping.model : undefined,
    // 创建时不覆盖连接的对话协议；与发现绑定使用相同的服务端默认值。
    chat_protocol: mapping.id ? (mapping.chat_protocol ?? mapping.api_protocol) as ChatProtocol | undefined : undefined,
    supports_chat: mapping.supports_chat ?? true,
    originalThinking: mapping.id ? thinkingDraftOf(mapping) : automaticThinking,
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
  if (!probeCapabilities(mapping).length) return "视频为异步任务，请在视频工作台确认报价后测试";
  return "";
}

/** 可测能力列表；用于诊断下拉。 */
export function probeCapabilities(mapping: SupplierMapping | undefined) {
  return (mapping?.effective_capabilities ?? []).filter(cap => !cap.startsWith("video_"));
}
