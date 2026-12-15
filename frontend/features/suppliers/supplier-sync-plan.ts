// 供应商同步的选择计划：纯函数，便于单测，不依赖 React 或浏览器。
//
// 同步契约（见 docs/unified-models.md 与 supplier_sync.py）：
// - 只应用管理员明确选择的项；缺失的上游模型只能停用或忽略，绝不自动删除映射。
// - 歧义候选必须由管理员显式指定标准模型，系统不按同名猜测。
// - 新建标准模型只能在“未匹配”候选项上做，且必须给出名称和至少一项能力。
// - 成本倍率 null 表示继承连接默认；显式 "0" 与省略是两种不同含义。

import { validMultiplier } from "../models/unified-types";
import type {
  ModelCapability,
  SupplierCandidate,
  SupplierSyncPreview,
} from "../../lib/unified-models/types";

/** 一行候选的处理方式。 */
export type RowAction = "skip" | "bind" | "create" | "disable";

/** 成本倍率的来源：keep 表示不改动，inherit 表示清空覆盖并继承默认。 */
export type MultiplierMode = "keep" | "inherit" | "custom";

/** 启用状态的含义：keep 表示保持现状，其它为明确设置。 */
export type EnableMode = "keep" | "on" | "off";

/** 一行候选项的管理员选择。 */
export type SyncRow = {
  upstream_model: string;
  action: RowAction;
  /** 绑定的标准模型；bind 必填。 */
  model_id: string;
  /** 新建标准模型名称；create 必填。 */
  name: string;
  /** 收窄后的映射能力；空数组表示继承标准模型能力。 */
  capabilities: ModelCapability[];
  /** 优先级文本；空表示保持当前（新映射由后端取默认 100）。 */
  priority: string;
  multiplierMode: MultiplierMode;
  /** 自定义成本倍率文本。 */
  multiplier: string;
  enableMode: EnableMode;
  /** 该行是否来自“上游已移除”的映射。 */
  removal: boolean;
};

/** 提交给 apply 接口的单条选择。 */
export type SyncSelection = {
  upstream_model: string;
  action: "map" | "add" | "ignore";
  model_id?: string;
  name?: string;
  capabilities?: ModelCapability[];
  enabled?: boolean;
  priority?: number;
  multiplier_override?: string | null;
};

export type SyncPlan = {
  selections: SyncSelection[];
  errors: { upstream_model: string; message: string }[];
};

/** 新建行的公共默认值，避免每处重复。 */
function blankRow(upstream_model: string, removal: boolean): SyncRow {
  return {
    upstream_model, action: "skip", model_id: "", name: "", capabilities: [], priority: "",
    multiplierMode: "keep", multiplier: "", enableMode: "keep", removal,
  };
}

/**
 * 由预览结果生成初始行状态。
 *
 * 精确匹配（add）默认选中并绑定，其余一律不处理，避免静默改变现有映射。
 *
 * Args:
 *   preview: 同步预览响应。
 *
 * Returns:
 *   与 candidates、removals 同序的行状态。
 */
export function initialRows(preview: Pick<SupplierSyncPreview, "candidates" | "removals">): SyncRow[] {
  const candidates = preview.candidates.map((candidate) => ({
    ...blankRow(candidate.upstream_model, false),
    action: candidate.action === "add" ? ("bind" as RowAction) : ("skip" as RowAction),
    model_id: candidate.action === "add" ? candidate.model_id ?? "" : "",
  }));
  const removals = preview.removals.map((removal) => blankRow(removal.upstream_model, true));
  return [...candidates, ...removals];
}

/**
 * 可选的“处理方式”，按候选项事实限制，避免界面给出后端必然拒绝的选项。
 *
 * Args:
 *   candidate: 候选项；上游已移除的行没有候选项。
 *   removal: 是否来自上游已移除的映射。
 */
export function actionOptions(candidate: SupplierCandidate | undefined, removal: boolean) {
  if (removal) {
    return [{ value: "skip" as RowAction, label: "暂不处理" },
      { value: "disable" as RowAction, label: "停用此映射" }];
  }
  const options: { value: RowAction; label: string }[] = [{ value: "skip", label: "暂不处理" }];
  options.push({ value: "bind", label: candidate?.action === "existing" ? "更新此映射" : "绑定已有标准模型" });
  if (candidate?.action === "unmatched") options.push({ value: "create", label: "新建标准模型" });
  return options;
}

/**
 * 校验并生成 apply 请求的选择列表。
 *
 * Args:
 *   rows: 当前行状态。
 *
 * Returns:
 *   选择列表与逐行错误。errors 非空时不应提交。
 */
export function buildSyncPlan(rows: SyncRow[]): SyncPlan {
  const selections: SyncSelection[] = [];
  const errors: { upstream_model: string; message: string }[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.action === "skip") continue;
    if (seen.has(row.upstream_model)) {
      errors.push({ upstream_model: row.upstream_model, message: "同一上游模型只能处理一次" });
      continue;
    }
    seen.add(row.upstream_model);
    // 上游已移除的映射只能停用，不携带任何改写身份的字段。
    if (row.action === "disable") {
      selections.push({ upstream_model: row.upstream_model, action: "map", enabled: false });
      continue;
    }
    if (row.action === "create") {
      if (!row.name.trim()) {
        errors.push({ upstream_model: row.upstream_model, message: "请填写新标准模型名称" });
        continue;
      }
      if (!row.capabilities.length) {
        errors.push({ upstream_model: row.upstream_model, message: "请至少选择一项能力" });
        continue;
      }
    }
    if (row.action === "bind" && !row.model_id) {
      errors.push({ upstream_model: row.upstream_model, message: "请选择一个标准模型" });
      continue;
    }
    const multiplier = multiplierField(row);
    if (multiplier.error) {
      errors.push({ upstream_model: row.upstream_model, message: multiplier.error });
      continue;
    }
    const priority = priorityField(row.priority);
    if (priority.error) {
      errors.push({ upstream_model: row.upstream_model, message: priority.error });
      continue;
    }
    const selection: SyncSelection = {
      upstream_model: row.upstream_model,
      action: row.action === "create" ? "add" : "map",
    };
    if (row.action === "bind") selection.model_id = row.model_id;
    if (row.action === "create") selection.name = row.name.trim();
    if (row.capabilities.length) selection.capabilities = [...row.capabilities].sort();
    if (priority.value !== undefined) selection.priority = priority.value;
    if (multiplier.value !== undefined) selection.multiplier_override = multiplier.value;
    const enabled = enableValue(row);
    if (enabled !== undefined) selection.enabled = enabled;
    selections.push(selection);
  }
  if (!selections.length && !errors.length) {
    errors.push({ upstream_model: "", message: "请至少选择一项要应用的处理" });
  }
  return { selections, errors };
}

/**
 * 启用字段：只有管理员明确选择才发送，保持现状时省略。
 *
 * Args:
 *   row: 行状态。
 */
export function enableValue(row: SyncRow): boolean | undefined {
  if (row.action === "create") {
    // 新建映射后端默认停用；勾选“立即启用”才显式启用。
    return row.enableMode === "on" ? true : undefined;
  }
  if (row.enableMode === "keep") return undefined;
  return row.enableMode === "on";
}

/**
 * 成本倍率字段：keep 省略、inherit 传 null、custom 传校验后的字符串。
 *
 * Args:
 *   row: 行状态。
 */
export function multiplierField(row: SyncRow): { value?: string | null; error?: string } {
  if (row.multiplierMode === "keep") return {};
  if (row.multiplierMode === "inherit") return { value: null };
  const text = row.multiplier.trim();
  if (!text) return { error: "请填写成本倍率，或改为继承默认" };
  if (!validMultiplier(text)) return { error: "成本倍率须为 0–1000，最多四位小数" };
  return { value: text };
}

/**
 * 优先级字段：空表示省略，否则必须是 −100000…100000 的整数。
 *
 * Args:
 *   text: 输入文本。
 */
export function priorityField(text: string): { value?: number; error?: string } {
  const trimmed = text.trim();
  if (!trimmed) return {};
  if (!/^-?\d+$/.test(trimmed)) return { error: "优先级须为整数" };
  const value = Number(trimmed);
  if (value < -100000 || value > 100000) return { error: "优先级须在 −100000 到 100000 之间" };
  return { value };
}

/** 行状态摘要，用于按钮计数与汇总条。 */
export function planSummary(rows: SyncRow[]) {
  const count = (action: RowAction) => rows.filter((row) => row.action === action).length;
  return {
    bind: count("bind"),
    create: count("create"),
    disable: count("disable"),
    total: rows.filter((row) => row.action !== "skip").length,
  };
}

/** 预览候选的计数，用于同步页的概览。 */
export function previewCounts(preview: Pick<SupplierSyncPreview, "candidates" | "removals">) {
  const counts = { existing: 0, add: 0, ambiguous: 0, unmatched: 0 };
  for (const candidate of preview.candidates) counts[candidate.action] += 1;
  return { ...counts, removals: preview.removals.length };
}
