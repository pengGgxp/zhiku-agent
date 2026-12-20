import type { ChatThinkingCapability } from "../../lib/unified-models/types";

export type ThinkingOverride = { scope: string; modelId: string; version: number; optionId: string };

const followSupplier = "跟随供应商";

export function resolveAgentThinking(capability?: ChatThinkingCapability, choice?: Pick<ThinkingOverride, "version" | "optionId"> | null) {
  const version = capability?.version ?? 0;
  const supplierOnly = capability?.source === "provider_default";
  const restricted = capability?.source === "restricted" || capability?.kind === "unsupported";
  const options = capability && !supplierOnly && !restricted && ["toggle", "effort", "budget"].includes(capability.kind) ? capability.options : [];
  const defaultOption = options.find(item => item.id === capability?.default_option_id);
  const option = (choice?.version === version && options.find(item => item.id === choice.optionId)) || defaultOption;
  const followsSupplier = supplierOnly || (options.length > 0 && capability?.default_option_id === null);
  const selectedLabel = option?.label ?? (followsSupplier ? followSupplier : "");
  const statusLabel = restricted ? "思考不可调" : supplierOnly ? followSupplier
    : capability?.kind === "fixed" ? "固定思考"
    : followsSupplier ? followSupplier : "未配置思考";
  return { version, options, defaultOption, optionId: option?.id ?? "", selectedLabel, followsSupplier, statusLabel };
}

export function scopedThinkingOverride(choice: ThinkingOverride | null, scope: string, modelId: string, capability?: ChatThinkingCapability) {
  return choice?.scope === scope && choice.modelId === modelId && choice.version === capability?.version ? choice : null;
}
