// 公开模型目录同步（models.dev）的类型与展示用纯函数。
//
// 边界（方案 A，lead 已确认）：
// - 美元与人民币报价一律按 1:1 数值乘以现有「每元积分」，无汇率、无利润、无手续费；
// - 同步只写共享模型的基准积分，不改任何供应商倍率、覆盖倍率或启用状态；
// - 换算以后端返回为准，前端只负责展示与选择，避免两套算法算出不同价格。

import type { Policy } from "../../model-types";

/** 公开目录的原始来源信息。 */
export type ImportSource = {
  url: string;
  version: string;
  fetched_at: string | null;
  cached: boolean;
  stale?: boolean;
  /** 缓存数据距本次请求的秒数；实时抓取为 0。 */
  age_seconds?: number | null;
  error: string | null;
};

/**
 * 换算基准：每元人民币可兑换的积分，用于把报价换算成积分。
 *
 * `fingerprint` 由后端对充值套餐规范序列化后哈希，用于在保存前发现
 * 每元积分已被改动，避免用旧基准算出错误价格。
 */
export type ImportReference = {
  credits_per_cny: string;
  unit: "CNY";
  /** 固定为 "1"，表示不做货币换算。 */
  usd_cny_rate: string;
  fingerprint?: string | null;
};

/** 基准价集合；同步接口统一用对象包裹，避免与数组形状混用。 */
export type PriceSet = { policies: Policy[] };

/** 原始美元报价；无法无损转成 JSON 数字时由后端保留十进制文本。 */
type RawUsdPrices = Partial<Record<"input" | "output" | "cache_read", number | string | null>>;

/** 目录里的一个上游模型及其公开报价。 */
export type PublicModel = {
  provider_id: string;
  provider_name: string;
  /**
   * 复合稳定键 `${provider_id}:${raw_model_id}`。
   *
   * models.dev 的上游 ID 可跨供应商重复，因此以此作为选择与应用的标识。
   */
  id: string;
  /** 上游原始模型 ID，仅在界面上用于识别。 */
  source_model_id?: string | null;
  name: string;
  canonical_model_id?: string | null;
  modalities?: { input?: string[]; output?: string[] } | null;
  context_limit?: number | null;
  output_limit?: number | null;
  /** 原始报价，单位为美元每百万 Token。 */
  prices: RawUsdPrices | null;
  currency: "USD";
  unit: "per_1m_tokens";
  /** 只表示目录中的存在状态，不表达可同步性。 */
  status?: "new" | "existing";
  /** 单项警告（例如手动定价），不阻断展示。 */
  warning?: ImportReason | string | null;
};

export type PublicCatalog = {
  source: ImportSource;
  reference?: ImportReference | null;
  models: PublicModel[];
};

/** 逐模型的同步判定结果。 */
export type ImportAction = "new" | "updated" | "unchanged" | "skipped";

/**
 * 不可同步或差异的原因。
 *
 * 与后端约定保持一致；未知值回落到通用文案，避免界面出现裸枚举。
 */
export type ImportReason =
  | "missing_cost"
  | "tiered_cost"
  | "unsupported_unit"
  | "missing_capability_price"
  | "invalid_price"
  | "precision_overflow"
  | "alias_conflict"
  | "version_conflict"
  | "source_unavailable"
  | "no_change"
  | "manual_pricing"
  | "manual_override";

/** 预览中的一条差异。 */
export type ImportPreviewItem = {
  /** 复合稳定键 `${provider_id}:${source_model_id}`。 */
  model_id: string;
  provider_id?: string;
  provider_name?: string;
  /** 上游原始模型 ID。 */
  source_model_id?: string | null;
  name?: string;
  action: ImportAction;
  reason?: ImportReason | string | null;
  detail?: string | null;
  /** 已保存的共享模型基准价；新增时为 null。 */
  before?: PriceSet | null;
  /** 同步后的基准价；前后端换算以此为准。 */
  after?: PriceSet | null;
  version?: number | null;
  /** 已存在的共享模型 ID；更新时须随版本一起提交。 */
  catalog_model_id?: string | null;
  /** 公开目录里的能力与容量，供管理员核对是否与预期模型一致。 */
  context_limit?: number | null;
  output_limit?: number | null;
  modalities?: { input?: string[]; output?: string[] } | null;
  /** 原始美元报价（每百万 Token），用于对照换算结果。 */
  prices?: RawUsdPrices | null;
  source?: { id: string; name: string } | null;
};

/** 单次应用允许的最大 selections 条数，超出须分批提交。 */
export const importBatchLimit = 500;

/**
 * 把待应用项切成后端可接受的批次。
 *
 * Args:
 *   items: 已选中的可应用项。
 *   limit: 单批上限，默认取后端限制。
 *
 * Returns:
 *   分批后的数组；空输入返回空数组。
 */
export function batchSelections<T>(items: T[], limit = importBatchLimit): T[][] {
  if (!items.length) return [];
  const size = Math.max(1, limit);
  const batches: T[][] = [];
  for (let index = 0; index < items.length; index += size)
    batches.push(items.slice(index, index + size));
  return batches;
}

/** `manual_pricing` 是警告而非阻断：仍需用户显式勾选才会覆盖。 */
export function isManualPricingWarning(item: ImportPreviewItem) {
  return item.reason === "manual_pricing";
}

export type ImportPreview = {
  source: ImportSource;
  reference: ImportReference;
  items: ImportPreviewItem[];
};

/** 应用结果中的单条记录。 */
export type ImportApplyItem = {
  model_id: string;
  action: ImportAction;
  catalog_model_id?: string | null;
  version?: number | null;
  reason?: string | null;
};

export type ImportApplyResult = {
  /** 已应用的模型，按条返回而非计数。 */
  applied: ImportApplyItem[];
  /** 被跳过的模型及原因。 */
  skipped: ImportApplyItem[];
  source: ImportSource;
};

/** 原因的中文说明，供界面逐项展示“为什么不能同步”。 */
export const importReasonLabels: Record<string, string> = {
  missing_cost: "公开目录没有这项报价",
  tiered_cost: "按上下文分档计价，无法折算为单一基准价",
  unsupported_unit: "报价单位不是每百万 Token",
  missing_capability_price: "缺少输入或输出报价，无法组成完整基准价",
  invalid_price: "报价数值无效或超出可表示范围",
  precision_overflow: "折算后积分精度超出四位小数，无法精确表示",
  alias_conflict: "该模型已对应多个共享模型，需要先人工归并",
  version_conflict: "该模型在预览后已被修改，请重新预览",
  source_unavailable: "公开目录暂时无法获取",
  no_change: "与当前基准价一致",
  manual_pricing: "当前价格与上次导入结果不同，可能已手动定价；确认后才会覆盖",
  manual_override: "已手动定价，本次未覆盖",
};

/** 动作的中文标签。 */
export const importActionLabels: Record<ImportAction, string> = {
  new: "新增",
  updated: "更新",
  unchanged: "无变化",
  skipped: "不可同步",
};

/**
 * 把原因枚举转成可读文案。
 *
 * Args:
 *   reason: 后端返回的原因，可能为空或未知。
 *
 * Returns:
 *   中文说明；未知原因给出不含枚举名的通用描述。
 */
export function importReasonText(reason: string | null | undefined) {
  if (!reason) return "";
  return importReasonLabels[reason] ?? "暂不支持同步该模型";
}

/**
 * 某条预览是否可以被选中应用。
 *
 * Args:
 *   item: 预览条目。
 */
export function selectable(item: ImportPreviewItem) {
  return item.action === "new" || item.action === "updated";
}

/**
 * 预览的统计摘要，用于确认区文案。
 *
 * Args:
 *   items: 预览条目。
 */
export function importSummary(items: ImportPreviewItem[]) {
  return {
    total: items.length,
    addable: items.filter((item) => item.action === "new").length,
    updatable: items.filter((item) => item.action === "updated").length,
    unchanged: items.filter((item) => item.action === "unchanged").length,
    skipped: items.filter((item) => item.action === "skipped").length,
  };
}

/**
 * 源数据的可见性判断：是否过期、是否需要提示缓存。
 *
 * Args:
 *   source: 来源信息。
 */
export function sourceHealth(source: ImportSource) {
  if (source.error) return { tone: "error" as const, text: "公开目录获取失败" };
  if (source.stale) return { tone: "warning" as const, text: "使用的是上次缓存的数据" };
  if (source.cached) return { tone: "muted" as const, text: "来自缓存" };
  return { tone: "muted" as const, text: "已获取最新数据" };
}

/**
 * 缓存年龄的可读文案。
 *
 * Args:
 *   seconds: 后端返回的 `age_seconds`。
 *
 * Returns:
 *   人类可读的时长；未知时返回空串，由调用方省略展示。
 */
export function cacheAgeText(seconds: number | null | undefined) {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return "";
  if (seconds < 60) return `${Math.round(seconds)} 秒前`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} 小时前`;
  return `${Math.round(seconds / 86400)} 天前`;
}

/**
 * 格式化抓取时间；无法解析时说明缺失而不是显示 Invalid Date。
 *
 * Args:
 *   value: ISO 时间串。
 */
export function fetchedAtText(value: string | null | undefined) {
  if (!value) return "未知";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "未知";
  return parsed.toLocaleString("zh-CN", { hour12: false });
}

/**
 * 美元每百万 Token 报价的展示文本。
 *
 * 合法十进制文本原样展示，让管理员核对来源，不做任何货币换算。
 *
 * Args:
 *   value: 数字或后端保留的原始十进制文本。
 */
export function usdPriceText(value: number | string | null | undefined) {
  if (typeof value === "string") {
    // 后端保留的是 JSON 数字的原始写法（包括指数）；不转成浮点数，以免丢失有效位。
    return /^(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)
      ? `$${value} / 百万 Token`
      : "—";
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "—";
  return `$${formatDecimal(value)} / 百万 Token`;
}

/**
 * 去掉浮点尾差，最多保留 6 位小数，避免 0.30000000000000004 这类显示。
 *
 * Args:
 *   value: 数值。
 */
export function formatDecimal(value: number) {
  if (!Number.isFinite(value)) return "—";
  return String(Number(value.toFixed(6)));
}

/**
 * 某条预览前后的三项积分对比，供确认前核对。
 *
 * 输入、缓存读取、输出都要列出：三者会分别写入共享模型，漏掉缓存读取
 * 会让管理员以为它没变。各自带单位，单位不同（1000 与 1000000）时
 * 必须分别标注，否则同一个数字会被误读成不同量级的价。
 *
 * Args:
 *   item: 预览条目。
 *
 * Returns:
 *   三项能力的 before/after 与各自单位。
 */
export function previewPriceRows(item: ImportPreviewItem) {
  const pick = (set: PriceSet | null | undefined, capability: string) =>
    set?.policies?.find((policy) => policy.capability === capability) ?? null;
  const row = (capability: string, label: string) => {
    const before = pick(item.before, capability);
    const after = pick(item.after, capability);
    const beforeUnit = before?.unit_size ?? null;
    const afterUnit = after?.unit_size ?? null;
    return {
      capability,
      label,
      before: before?.credits_per_unit ?? null,
      after: after?.credits_per_unit ?? null,
      beforeUnitSize: beforeUnit,
      afterUnitSize: afterUnit,
      unitSize: after?.unit_size ?? before?.unit_size ?? 1000,
      /** 前后单位不同时界面必须分别标注，避免误读量级。 */
      unitChanged: beforeUnit !== null && afterUnit !== null && beforeUnit !== afterUnit,
      // 按数值比较："100.00" 与 100 是同一个价格，不能误报成更新。
      changed: !samePrice(before?.credits_per_unit, after?.credits_per_unit),
      /** 该项在同步后没有价格（缺报价），界面要明确提示而不是显示 0。 */
      afterMissing: !after,
    };
  };
  return [
    row("llm_input_tokens", "输入"),
    row("llm_cached_input_tokens", "缓存读取"),
    row("llm_output_tokens", "输出"),
  ];
}

/**
 * 单位数值的可读标注，用于同一行内区分前后单位。
 *
 * Args:
 *   unitSize: 每单位 Token 数。
 */
export function unitText(unitSize: number | null | undefined) {
  if (unitSize === null || unitSize === undefined) return "—";
  return `积分 / ${unitSize.toLocaleString()} Token`;
}

/**
 * 模型信息的可读摘要：上下文、输出上限与输入模态。
 *
 * 管理员需要据此核对换算到的确实是公开目录里的同一个模型，
 * 而不是同名但能力不同的条目。
 *
 * Args:
 *   item: 预览条目。
 *
 * Returns:
 *   逐项文案；缺失的项不编造。
 */
export function modelFacts(item: ImportPreviewItem) {
  const facts: string[] = [];
  if (item.context_limit) facts.push(`上下文 ${formatCount(item.context_limit)}`);
  if (item.output_limit) facts.push(`输出上限 ${formatCount(item.output_limit)}`);
  const input = item.modalities?.input ?? [];
  if (input.length) facts.push(`输入 ${input.join("、")}`);
  return facts;
}

/**
 * 大数值的可读展示（1050000 → 1,050,000）。
 *
 * Args:
 *   value: 正整数。
 */
export function formatCount(value: number) {
  return value.toLocaleString("zh-CN");
}

/**
 * 分批应用的部分成功摘要。
 *
 * 多批提交中途失败时，必须同时说明「前面已成功多少」与「后面还有多少没做完」，
 * 否则管理员会以为整批失败而重复提交已成功的部分。
 *
 * Args:
 *   applied: 已成功条数。
 *   remaining: 尚未提交或失败的条数。
 *   total: 本次选中的总条数。
 */
export function partialFailureText(applied: number, remaining: number, total: number) {
  if (applied <= 0) return `本次没有模型应用成功，${remaining} 个未应用。`;
  return `已成功应用 ${applied} 个，剩余 ${remaining} 个未应用（共选中 ${total} 个）。`;
}

/**
 * 从基准价集合里读取某一能力的积分值。
 *
 * Args:
 *   set: 后端返回的 `{policies:[...]}`。
 *   capability: 目标能力。
 */
export function priceIn(set: PriceSet | null | undefined, capability: string) {
  return set?.policies?.find((policy) => policy.capability === capability)?.credits_per_unit ?? null;
}

/**
 * 判断两个价格是否等价，兼容数字与十进制字符串两种表示。
 *
 * Args:
 *   left: 变化前价格。
 *   right: 变化后价格。
 *
 * Returns:
 *   true 表示数值相同（含同为缺失）。
 */
export function samePrice(left: number | string | null | undefined,
                          right: number | string | null | undefined) {
  const normalize = (value: number | string | null | undefined) => {
    if (value === null || value === undefined) return null;
    const text = String(value).trim();
    if (!/^\d+(?:\.\d+)?$/.test(text)) return text;
    // 去掉小数尾零后再比较，避免 "100.00" 与 "100" 被当成不同价格。
    return text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text;
  };
  return normalize(left) === normalize(right);
}

/**
 * 是否展示“无变化”和“不可同步”分组。
 *
 * Args:
 *   items: 预览条目。
 */
export function hiddenGroups(items: ImportPreviewItem[]) {
  return {
    unchanged: items.some((item) => item.action === "unchanged"),
    skipped: items.some((item) => item.action === "skipped"),
  };
}

/**
 * 全选/取消全选的候选集合，只包含可应用项。
 *
 * Args:
 *   items: 预览条目。
 */
export function selectableIds(items: ImportPreviewItem[]) {
  return items.filter(selectable).map((item) => item.model_id);
}
