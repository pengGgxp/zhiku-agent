// 图片能力预设的匹配与套用（#189）。
//
// 目录由 `GET /site/admin/model-connections/image-presets` 提供，参数与官方依据
// 都来自 `backend/app/images/presets.py`，前端不复制尺寸或质量清单。
//
// 三条硬约束：
// - 只按「显式身份」匹配：预设 ID 与目录声明的模型别名，完全相等才算命中；
//   未知模型保持自定义，不按名称相似度猜预设。
// - 套用预设不自动开放高成本规格：新开放的操作只取目录中成本最低的质量，
//   且只用第一个尺寸（有方形时优先方形）。
// - 目录之外不存在价格；这里绝不写入售价或成本价。

import type { ImageConfig } from "../../app/model-types";

export type ImageOperation = "generate" | "edit";

/** 目录条目；字段名与后端返回一致，不额外重命名。 */
export type ImagePreset = {
  id: string;
  name: string;
  revision: number;
  verified_at: string;
  source: string;
  protocols: ImageConfig["protocol"][];
  operations: ImageOperation[];
  max_count: number;
  max_references: number;
  size_label: string;
  quality_label: string;
  omit_resolution: boolean;
  sizes: { value: string; label: string; ratio: string }[];
  qualities: { value: string; label: string }[];
  /** 目录显式声明的模型别名；缺省时只认预设 ID 本身。 */
  model_ids?: string[];
};

type Spec = ImageConfig["specs"][number];

export const operationLabels: Record<ImageOperation, string> = { generate: "图片生成", edit: "图片编辑" };

export const protocolLabels: Record<ImageConfig["protocol"], string> = {
  openai_images: "OpenAI Images",
  responses: "Responses 原生生图",
  gemini: "Gemini 原生",
};

const keyOf = (spec: Pick<Spec, "size" | "quality">) => `${spec.size}|${spec.quality}`;

/**
 * 质量档位的相对成本，用于挑选保守默认值。
 *
 * 数值只表达目录内的相对高低，不代表任何货币金额。
 */
const qualityRank: Record<string, number> = {
  "512": 0, low: 0,
  medium: 1, "1K": 1, standard: 1, native: 1,
  auto: 2, high: 2, "2K": 2,
  "4K": 3, xhigh: 3,
  max: 4,
};

function rankOf(quality: string) {
  return qualityRank[quality] ?? 2;
}

/** 规格的成本提示；空串表示目录里没有成本档信息。 */
export function qualityCostNote(quality: string) {
  const rank = rankOf(quality);
  return rank >= 3 ? "高成本" : rank === 2 ? "较高成本" : "";
}

/**
 * 模型标识的规范化。
 *
 * 只去掉供应商常用的「命名空间/」前缀，其余部分保持原样：
 * 不做前缀、后缀或相似度匹配，避免把未知模型误认成某个预设。
 *
 * Args:
 *   value: 上游模型 ID、标准模型键或预设别名。
 */
export function presetIdentity(value: string | null | undefined) {
  const text = (value ?? "").trim().toLowerCase();
  if (!text) return "";
  const slash = text.lastIndexOf("/");
  return slash >= 0 ? text.slice(slash + 1) : text;
}

/** 预设接受的全部显式身份。 */
export function presetIdentities(preset: ImagePreset) {
  const aliases = preset.id === "gpt-image-1" ? ["gpt-image-1.5", "gpt-image-1-mini"]
    : preset.id.startsWith("gemini-3") ? [`${preset.id}-preview`] : [];
  return [preset.id, ...aliases, ...(preset.model_ids ?? [])].map(presetIdentity).filter(Boolean);
}

/**
 * 按模型与协议匹配预设。
 *
 * Args:
 *   presets: 目录条目。
 *   identifiers: 可用于判断模型的显式标识（上游模型 ID、标准模型键、规范 ID）。
 *   protocol: 当前图片协议；不属于预设协议时不计命中。
 *   operations: 需要包含的操作；任一不满足即不计命中。
 *
 * Returns:
 *   命中的预设；null 表示目录里没有明确对应的条目。
 */
export function matchImagePreset(
  presets: ImagePreset[] | null | undefined,
  identifiers: (string | null | undefined)[],
  protocol: ImageConfig["protocol"],
  operations: ImageOperation[],
): ImagePreset | null {
  const wanted = new Set(identifiers.map(presetIdentity).filter(Boolean));
  if (!wanted.size) return null;
  for (const preset of presets ?? []) {
    if (!preset.protocols.includes(protocol)) continue;
    if (operations.some((operation) => !preset.operations.includes(operation))) continue;
    if (presetIdentities(preset).some((identity) => wanted.has(identity))) return preset;
  }
  return null;
}

/**
 * 已保存配置与预设的偏差，用于提示为什么不能直接保存。
 *
 * Args:
 *   config: 图片配置草稿。
 *   preset: 目录条目；null 表示自定义配置。
 *
 * Returns:
 *   偏差说明列表；空数组表示一致。
 */
export function presetMismatches(config: ImageConfig, preset: ImagePreset | null) {
  if (!preset) {
    return config.preset_revision === null || config.preset_revision === undefined ? [] : ["自定义配置不能指定预设修订号"];
  }
  const issues: string[] = [];
  if (config.preset_revision !== preset.revision) issues.push("预设已更新，请重新确认规格");
  if (!preset.protocols.includes(config.protocol)) {
    issues.push(`该预设不支持${protocolLabels[config.protocol]}`);
  }
  const sizes = new Set(preset.sizes.map((size) => size.value));
  const qualities = new Set(preset.qualities.map((quality) => quality.value));
  const outside = config.specs.filter((spec) => !sizes.has(spec.size) || !qualities.has(spec.quality)
    || !preset.operations.includes(spec.operation));
  if (outside.length) issues.push(`${outside.length} 项规格不属于该预设`);
  const limit = config.protocol === "openai_images" ? preset.max_count : 1;
  if (config.max_count > limit) issues.push(`最多生成 ${limit} 张`);
  if (config.max_references > preset.max_references) issues.push(`最多参考 ${preset.max_references} 张`);
  return issues;
}

/** 首条偏差说明；空串表示与预设一致。 */
export function presetMismatchError(config: ImageConfig, preset: ImagePreset | null) {
  return presetMismatches(config, preset)[0] ?? "";
}

/**
 * 规格变更后同步默认值，避免默认规格指向已被移除的组合。
 *
 * Args:
 *   value: 当前配置。
 *   specs: 新的规格矩阵。
 */
export function withImageDefaults(value: ImageConfig, specs: Spec[]): ImageConfig {
  const defaults = { ...value.defaults };
  for (const operation of ["generate", "edit"] as const) {
    const current = defaults[operation] ?? { size: value.default_size, quality: value.default_quality };
    const rows = specs.filter((spec) => spec.operation === operation);
    const next = rows.find((spec) => keyOf(spec) === keyOf(current)) ?? rows[0];
    if (next) defaults[operation] = { size: next.size, quality: next.quality };
    else if (value.specs.some((spec) => spec.operation === operation)) delete defaults[operation];
  }
  return { ...value, specs, defaults };
}

/** 预设的保守基线规格：成本最低的质量 + 首选尺寸。 */
export function presetBaseline(preset: ImagePreset) {
  const quality = preset.qualities.reduce<{ value: string; label: string } | undefined>(
    (best, item) => (best && rankOf(best.value) <= rankOf(item.value) ? best : item), undefined);
  const size = preset.sizes.find((item) => item.ratio === "1:1") ?? preset.sizes[0];
  if (!quality || !size) return null;
  return { size: size.value, quality: quality.value };
}

/**
 * 套用预设：收紧协议与上限，保留仍然合法的规格，并为已启用的操作补一条保守基线。
 *
 * 只补成本最低的组合，绝不因为套用预设而额外开放高价规格；其他规格仍需管理员勾选。
 *
 * Args:
 *   value: 当前配置草稿。
 *   preset: 目录条目。
 *   operations: 需要补基线的操作；留空表示只处理已启用的操作。
 */
export function applyImagePreset(value: ImageConfig, preset: ImagePreset, operations?: ImageOperation[]) {
  const targets = operations?.length ? operations : (["generate", "edit"] as const).filter((op) => value[op]);
  const protocol = preset.protocols.includes(value.protocol) ? value.protocol : preset.protocols[0];
  const sizes = new Set(preset.sizes.map((item) => item.value));
  const qualities = new Set(preset.qualities.map((item) => item.value));
  const specs: Spec[] = value.specs.filter((spec) => sizes.has(spec.size) && qualities.has(spec.quality)
    && preset.operations.includes(spec.operation));
  const baseline = presetBaseline(preset);
  for (const operation of targets) {
    if (!preset.operations.includes(operation) || !baseline) continue;
    if (specs.some((spec) => spec.operation === operation)) continue;
    specs.push({ operation, size: baseline.size, quality: baseline.quality,
      credits_per_image: null, cost_per_image: null });
  }
  return withImageDefaults({
    ...value,
    preset_id: preset.id,
    default_size: baseline?.size ?? value.default_size,
    default_quality: baseline?.quality ?? value.default_quality,
    preset_revision: preset.revision,
    protocol,
    max_count: Math.min(value.max_count, protocol === "openai_images" ? preset.max_count : 1),
    max_references: Math.min(value.max_references, preset.max_references),
  }, specs);
}

/** 批选仅补齐缺失组合，不覆盖原有记录。 */
export function missingSpecs(value: ImageConfig, operation: ImageOperation, sizes: string[], qualities: string[]): Spec[] {
  const existing = new Set(value.specs.filter((s) => s.operation === operation).map(keyOf));
  return sizes.flatMap((size) => qualities.filter((quality) => !existing.has(keyOf({ size, quality })))
    .map((quality) => ({ operation, size, quality, credits_per_image: null, cost_per_image: null })));
}

/** 切回自定义：保留全部规格与默认值，只断开预设绑定。 */
export function detachImagePreset(value: ImageConfig): ImageConfig {
  return { ...value, preset_id: null, preset_revision: null };
}

/** 套用预设前给管理员核对的变化摘要。 */
export function presetApplySummary(value: ImageConfig, preset: ImagePreset, operations?: ImageOperation[]) {
  const next = applyImagePreset(value, preset, operations);
  const added = next.specs.filter((spec) => !value.specs.some((item) => keyOf(item) === keyOf(spec)
    && item.operation === spec.operation));
  const removed = value.specs.length + added.length - next.specs.length;
  const lines = [`预设：${preset.name}`];
  if (value.protocol !== next.protocol) {
    lines.push(`协议：${protocolLabels[value.protocol]} → ${protocolLabels[next.protocol]}`);
  }
  if (added.length) {
    lines.push(`新增 ${added.length} 项基线规格：${added.map((spec) => `${operationLabels[spec.operation]} ${spec.size} · ${spec.quality}`).join("；")}`);
  }
  if (removed > 0) lines.push(`移除 ${removed} 项不属于该预设的规格`);
  if (next.max_count !== value.max_count) lines.push(`最多生成张数：${value.max_count} → ${next.max_count}`);
  if (next.max_references !== value.max_references) {
    lines.push(`最多参考图：${value.max_references} → ${next.max_references}`);
  }
  lines.push("价格在「模型定价」中按标准模型维护，本次不涉及售价。");
  return lines;
}

/** 质量列的中文说明，用于表头与确认文案。 */
export function qualityLabelOf(preset: ImagePreset | null, quality: string) {
  return preset?.qualities.find((item) => item.value === quality)?.label ?? quality;
}

/** 尺寸列的中文说明；Gemini 下为宽高比名称。 */
export function sizeLabelOf(preset: ImagePreset | null, size: string) {
  return preset?.sizes.find((item) => item.value === size)?.label ?? size;
}
