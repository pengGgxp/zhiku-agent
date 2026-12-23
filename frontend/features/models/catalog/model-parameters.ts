import type { ModelTechnicalParameters } from "../../../lib/unified-models/types";

export const numericParameters = {
  context_window: "上下文窗口（Token）",
  max_input_tokens: "输入上限（Token）",
  max_output_tokens: "输出上限（Token）",
} as const;

export const modalityParameters = {
  input_modalities: "输入模态声明",
  output_modalities: "输出模态声明",
} as const;

export const booleanParameters = {
  supports_tools: "工具调用",
  supports_reasoning: "推理",
  supports_structured_output: "结构化输出",
  supports_temperature: "温度设置",
  supports_attachments: "对话附件",
} as const;

const keys = <T extends object>(labels: T) => Object.keys(labels) as (keyof T)[];
export const numericParameterKeys = keys(numericParameters);
export const modalityParameterKeys = keys(modalityParameters);
export const booleanParameterKeys = keys(booleanParameters);
export const parameterLabels = { ...numericParameters, ...modalityParameters, ...booleanParameters };
export const parameterKeys = keys(parameterLabels);
export type ParameterDraft = Record<keyof typeof parameterLabels, string>;

export function modelKeyError(key: string) {
  if (!key) return "请填写模型 ID";
  return /^[a-z0-9][a-z0-9._:/-]{0,199}$/.test(key) ? ""
    : "模型 ID 须以小写字母或数字开头，仅允许小写字母、数字和 . _ : / -，最多 200 个字符";
}

export function parameterDraft(values: ModelTechnicalParameters = {}): ParameterDraft {
  return Object.fromEntries(parameterKeys.map((key) => {
    const value = values[key];
    return [key, Array.isArray(value) ? value.length ? value.join("、") : "无" : String(value ?? "")];
  })) as ParameterDraft;
}

export function parameterPayload(draft: ParameterDraft, original = parameterDraft()) {
  const values: ModelTechnicalParameters = {};
  for (const key of numericParameterKeys) {
    const value = draft[key].trim();
    if (draft[key] === original[key]) continue;
    if (value && (!/^\d+$/.test(value) || Number(value) > 2_147_483_647 || Number(value) <= 0)) {
      return { error: `${numericParameters[key]}必须是 1 至 2,147,483,647 的正整数` } as const;
    }
    values[key] = value ? Number(value) : null;
  }
  for (const key of modalityParameterKeys) {
    if (draft[key] === original[key]) continue;
    if (draft[key].trim() === "无") { values[key] = []; continue; }
    const valuesEntered = draft[key].split(/[,，、]/).map((item) => item.trim()).filter(Boolean);
    if (valuesEntered.length > 16 || valuesEntered.some((item) => !/^[a-z][a-z0-9_-]{0,31}$/.test(item))) {
      return { error: `${modalityParameters[key]}最多填写 16 项，每项使用小写字母开头及字母、数字、下划线或连字符` } as const;
    }
    values[key] = valuesEntered.length ? [...new Set(valuesEntered)] : null;
  }
  for (const key of booleanParameterKeys) {
    if (draft[key] === original[key]) continue;
    const value = draft[key];
    values[key] = value === "" ? null : value === "true";
  }
  const context = Number(draft.context_window.trim());
  if (context && [draft.max_input_tokens, draft.max_output_tokens].some((value) => Number(value.trim()) > context)) {
    return { error: "输入或输出上限不能大于上下文窗口" } as const;
  }
  return { values } as const;
}

export function parameterValueText(value: ModelTechnicalParameters[keyof ModelTechnicalParameters]) {
  if (value == null) return "未知";
  if (typeof value === "boolean") return value ? "支持" : "不支持";
  if (Array.isArray(value)) return value.length ? value.join("、") : "无";
  return value.toLocaleString("zh-CN");
}

export function parameterRows(parameters: {
  before: ModelTechnicalParameters | null; after: ModelTechnicalParameters | null; manual_fields: string[];
}) {
  return parameterKeys.flatMap((key) => {
    const before = parameters.before?.[key];
    const after = parameters.after?.[key];
    if (before == null && after == null) return [];
    const left = parameterValueText(before);
    const right = parameterValueText(after);
    return [{ key, label: parameterLabels[key], before: left, after: right,
      changed: left !== right, manual: parameters.manual_fields.includes(key) }];
  });
}
