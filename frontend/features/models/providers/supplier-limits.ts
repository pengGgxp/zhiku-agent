import type { ModelTechnicalParameters } from "../../../lib/unified-models";

export const TOKEN_FIELDS = [
  ["context_window", "上下文窗口（Token）"],
  ["max_input_tokens", "最大输入（Token）"],
  ["max_output_tokens", "最大输出（Token）"],
] as const;

export const MODALITY_FIELDS = [
  ["input_modalities", "输入模态"],
  ["output_modalities", "输出模态"],
] as const;

export const FLAG_FIELDS = [
  ["supports_tools", "工具调用"],
  ["supports_reasoning", "思考"],
  ["supports_structured_output", "结构化输出"],
  ["supports_temperature", "温度参数"],
  ["supports_attachments", "对话附件"],
] as const;

type FieldKey = (typeof TOKEN_FIELDS | typeof MODALITY_FIELDS | typeof FLAG_FIELDS)[number][0];
export type LineLimitDraft = Record<FieldKey, string>;

export function limitDraftOf(parameters: ModelTechnicalParameters = {}): LineLimitDraft {
  const fields = [...TOKEN_FIELDS, ...MODALITY_FIELDS, ...FLAG_FIELDS];
  return Object.fromEntries(fields.map(([key]) => {
    const value = parameters[key];
    return [key, Array.isArray(value) ? value.length ? value.join(", ") : "无" : value == null ? "" : String(value)];
  })) as LineLimitDraft;
}

export function capacityValue(text: string): { value: number | null; error?: string } {
  const trimmed = text.trim();
  if (!trimmed) return { value: null };
  const value = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || value < 1 || value > 2_147_483_647) {
    return { value: null, error: "须为 1 到 2147483647 之间的整数" };
  }
  return { value };
}

export function parseLimits(draft: LineLimitDraft): { parameters: ModelTechnicalParameters; error?: string } {
  const parameters: ModelTechnicalParameters = {};
  for (const [key, label] of TOKEN_FIELDS) {
    const { value, error } = capacityValue(draft[key]);
    if (error) return { parameters, error: `${label}：${error}` };
    if (value !== null) parameters[key] = value;
  }
  for (const [key, label] of MODALITY_FIELDS) {
    if (!draft[key].trim()) continue;
    if (draft[key].trim() === "无") { parameters[key] = []; continue; }
    const list = draft[key].split(/[,，、]/).map((value) => value.trim());
    if (list.length > 16 || list.some((value) => !/^[a-z][a-z0-9_-]{0,31}$/.test(value))) {
      return { parameters, error: `${label}须用逗号分隔（如 text, image），最多 16 项` };
    }
    if (new Set(list).size !== list.length) return { parameters, error: `${label}不能重复` };
    parameters[key] = list;
  }
  for (const [key] of FLAG_FIELDS) {
    if (draft[key] === "true" || draft[key] === "false") parameters[key] = draft[key] === "true";
  }
  const { context_window, max_input_tokens, max_output_tokens } = parameters;
  if (context_window && Math.max(max_input_tokens ?? 0, max_output_tokens ?? 0) > context_window) {
    return { parameters, error: "线路的输入或输出上限不能大于线路的上下文窗口" };
  }
  return { parameters };
}

/** 与后端 runtime_parameters 的取小值、交集及布尔能力收窄一致，用于保存前预览。 */
export function resolveLineLimits(standard: ModelTechnicalParameters = {}, line: ModelTechnicalParameters = {}) {
  const effective: ModelTechnicalParameters = {};
  for (const [key] of TOKEN_FIELDS) {
    const base = standard[key], override = line[key];
    const value = base == null ? override : override == null ? base : Math.min(base, override);
    if (value != null) effective[key] = value;
  }
  for (const [key] of MODALITY_FIELDS) {
    const base = standard[key], override = line[key];
    const value = base == null ? override : override == null ? base : base.filter((item) => override.includes(item));
    if (value != null) effective[key] = [...value].sort();
  }
  for (const [key] of FLAG_FIELDS) {
    const base = standard[key], override = line[key];
    const value = base == null ? override : override == null ? base : base && override;
    if (value != null) effective[key] = value;
  }
  return effective;
}

export function lineLimitError(draft: LineLimitDraft, standard: ModelTechnicalParameters, thinkingAdapter = "none") {
  const { parameters, error } = parseLimits(draft);
  if (error) return error;
  const effective = resolveLineLimits(standard, parameters);
  const { context_window, max_output_tokens } = effective;
  if (context_window && max_output_tokens && max_output_tokens * 100 >= context_window * 95) {
    return "生效的最大输出须小于上下文窗口减去 5% 安全余量";
  }
  if (effective.supports_reasoning === false && thinkingAdapter !== "none") {
    return "生效参数不支持思考；请先在模型配置中移除该线路的思考适配器";
  }
  return "";
}

export function limitText(value: ModelTechnicalParameters[FieldKey]) {
  if (value == null) return "未声明";
  if (typeof value === "boolean") return value ? "支持" : "不支持";
  if (Array.isArray(value)) return value.length ? value.join(", ") : "无共同模态";
  return String(value);
}

/** 草稿预计不扩大协议能力，已保存线路直接显示服务端回读。 */
export function previewLineLimits(standard: ModelTechnicalParameters, line: ModelTechnicalParameters, limitedProtocol: boolean) {
  const effective = resolveLineLimits(standard, line);
  return limitedProtocol ? { ...effective, supports_tools: false, supports_temperature: false } : effective;
}
