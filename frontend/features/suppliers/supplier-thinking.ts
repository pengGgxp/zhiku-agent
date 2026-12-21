import { emptyThinking, type ChatProtocol, type ThinkingConfig } from "../../app/model-types";
import type { SupplierMapping } from "./supplier-types";

export type ThinkingSource = "manual" | "inherited" | "provider_default" | "unconfigured" | "restricted";

export type ThinkingDraft = { mode: "automatic" } | { mode: "manual"; config: ThinkingConfig };

export const automaticThinking: ThinkingDraft = { mode: "automatic" };

/** 只从原始配置识别手动覆盖，继承的配置不能作为原始数据。 */
export function thinkingDraftOf(mapping?: Pick<SupplierMapping, "thinking"> | null): ThinkingDraft {
  return mapping?.thinking && mapping.thinking.kind !== "unconfigured"
    ? { mode: "manual", config: mapping.thinking } : automaticThinking;
}

/** 按字段比较，避免 DTO 属性顺序变化触发不必要的更新；档位顺序仍保留。 */
function sameConfig(left: ThinkingConfig, right: ThinkingConfig) {
  return (Object.keys(emptyThinking) as (keyof ThinkingConfig)[]).every((key) => key === "options"
    ? left.options.length === right.options.length && left.options.every((item, index) => {
      const other = right.options[index];
      return item.id === other.id && item.label === other.label && item.value === other.value;
    }) : left[key] === right[key]);
}

export function thinkingWrite(draft: ThinkingDraft, original: ThinkingDraft): { thinking?: ThinkingConfig | null } {
  if (draft.mode === "automatic") return original.mode === "manual" ? { thinking: null } : {};
  if (original.mode === "manual" && sameConfig(draft.config, original.config)) return {};
  return { thinking: draft.config };
}

/** 已知档位可作为手动起点；未知能力不假设协议或档位就等于模型支持。 */
export function manualThinking(automatic?: ThinkingConfig): ThinkingDraft {
  return { mode: "manual", config: automatic && !["unconfigured", "unsupported"].includes(automatic.kind)
    ? structuredClone(automatic) : structuredClone(emptyThinking) };
}

export function thinkingAdapters(protocol: ChatProtocol): Exclude<ThinkingConfig["adapter"], "none">[] {
  if (protocol === "responses") return ["openai"];
  if (protocol === "anthropic" || protocol === "gemini") return [protocol];
  return ["deepseek", "bailian", "openai"];
}

export function changedThinkingError(draft: ThinkingDraft, original: ThinkingDraft, protocol: ChatProtocol,
  restricted: boolean, verified?: ThinkingConfig) {
  if (draft.mode !== "manual" || !("thinking" in thinkingWrite(draft, original))) return "";
  const { config } = draft;
  if (config.kind === "unconfigured") return "请选择手动思考方式，或恢复自动继承";
  if (config.kind === "unsupported") return "";
  if (restricted) return "标准模型或线路已禁用思考；请恢复自动或移除该限制";
  if (!thinkingAdapters(protocol).some((adapter) => adapter === config.adapter)) return "思考适配器与线路对话协议不兼容";
  if (verified?.adapter === config.adapter && verified.kind === config.kind
    && config.options.some((option) => !verified.options.some((item) => item.value === option.value))) {
    return "请只选择此线路已确认的思考档位";
  }
  return "";
}

export function thinkingSummary(config: ThinkingConfig | undefined, source?: ThinkingSource) {
  if (source === "restricted") return "已禁用思考";
  if (source === "provider_default") return "跟随供应商（无已确认的可选档位）";
  if (!config) return "未返回思考设置";
  if (config.kind === "unsupported") return "不支持思考";
  if (config.kind === "unconfigured") return "未确认思考能力";
  if (config.kind === "fixed") return "固定思考，不可调";
  const option = config.options.find((item) => item.id === config.default_option_id);
  return option ? `默认 ${option.label}（${option.value}${config.kind === "budget" ? " Token" : ""}）` : "默认跟随供应商";
}
