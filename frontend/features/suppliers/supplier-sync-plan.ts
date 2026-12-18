// 同步只修改已有线路，或把新上游 ID 绑定到已存在的标准模型。

import { validMultiplier } from "../models/unified-types";
import type { MappingMatch, SupplierSyncPreview } from "../../lib/unified-models/types";

export type RowAction = "skip" | "bind" | "update" | "disable";
export type MultiplierMode = "keep" | "inherit" | "custom";
export type EnableMode = "keep" | "on" | "off";

export type SyncRow = {
  upstream_model: string;
  kind: "unbound" | "bound" | "removed";
  action: RowAction;
  model_id: string;
  priority: string;
  multiplierMode: MultiplierMode;
  multiplier: string;
  enableMode: EnableMode;
};

export type SyncPlan = {
  selections: MappingMatch[];
  errors: { upstream_model: string; message: string }[];
};

function blankRow(upstream_model: string, kind: SyncRow["kind"]): SyncRow {
  return { upstream_model, kind, action: "skip", model_id: "", priority: "",
    multiplierMode: "keep", multiplier: "", enableMode: "keep" };
}

/** 精确匹配也只是线索，不自动纳入批量操作。 */
export function initialRows(preview: Pick<SupplierSyncPreview, "candidates" | "removals">): SyncRow[] {
  return [
    ...preview.candidates.map((candidate) => blankRow(candidate.upstream_model,
      candidate.action === "existing" ? "bound" : "unbound")),
    ...preview.removals.map((removal) => blankRow(removal.upstream_model, "removed")),
  ];
}

export function actionOptions(kind: SyncRow["kind"]): { value: RowAction; label: string }[] {
  const action = {
    unbound: { value: "bind", label: "绑定已有标准模型" },
    bound: { value: "update", label: "更新线路设置" },
    removed: { value: "disable", label: "停用此映射" },
  } as const;
  return [{ value: "skip", label: "暂不处理" }, action[kind]];
}

/** 从标准模型页回跳，只预选用户添加的模型；仍需点击「应用选择」。 */
export function restoreSyncSelection(rows: SyncRow[], upstream: string, modelId: string, modelIds: ReadonlySet<string>) {
  if (!modelIds.has(modelId)) return rows;
  return rows.map((row) => row.kind === "unbound" && row.upstream_model === upstream
    ? { ...row, action: "bind" as const, model_id: modelId }
    : row);
}

export function buildSyncPlan(rows: SyncRow[], modelIds: ReadonlySet<string>): SyncPlan {
  const selections: MappingMatch[] = [];
  const errors: SyncPlan["errors"] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.action === "skip") continue;
    const upstream_model = row.upstream_model.trim();
    const fail = (message: string) => errors.push({ upstream_model, message });
    if (seen.has(upstream_model)) {
      fail("同一上游模型只能处理一次");
      continue;
    }
    seen.add(upstream_model);
    if (!actionOptions(row.kind).some((option) => option.value === row.action)) {
      fail("这项处理不适用于当前绑定状态，请重新预览");
      continue;
    }
    if (row.action === "disable") {
      selections.push({ upstream_model, action: "map", enabled: false });
      continue;
    }
    if (row.action === "bind" && !modelIds.has(row.model_id)) {
      fail("请选择一个已有的标准模型");
      continue;
    }
    const multiplier = multiplierField(row);
    const priority = priorityField(row.priority);
    const issue = multiplier.error || priority.error;
    if (issue) {
      fail(issue);
      continue;
    }
    const selection: MappingMatch = { upstream_model, action: "map" };
    // 已绑定线路只发配置，不携带可改写身份的字段。
    if (row.action === "bind") selection.model_id = row.model_id;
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

export function enableValue(row: SyncRow): boolean | undefined {
  if (row.enableMode === "keep") return undefined;
  return row.enableMode === "on";
}

/** 保持时省略；null 表示清除覆盖，显式 0 保留。 */
export function multiplierField(row: SyncRow): { value?: string | null; error?: string } {
  if (row.multiplierMode === "keep") return {};
  if (row.multiplierMode === "inherit") return { value: null };
  const text = row.multiplier.trim();
  if (!text) return { error: "请填写成本倍率，或改为继承默认" };
  if (!validMultiplier(text)) return { error: "成本倍率须为 0–1000，最多四位小数" };
  return { value: text };
}

export function priorityField(text: string): { value?: number; error?: string } {
  const trimmed = text.trim();
  if (!trimmed) return {};
  if (!/^-?\d+$/.test(trimmed)) return { error: "优先级须为整数" };
  const value = Number(trimmed);
  if (value < -100000 || value > 100000) return { error: "优先级须在 −100000 到 100000 之间" };
  return { value };
}

export function planSummary(rows: SyncRow[]) {
  const count = (action: RowAction) => rows.filter((row) => row.action === action).length;
  return { bind: count("bind"), update: count("update"), disable: count("disable"),
    total: rows.filter((row) => row.action !== "skip").length };
}

export function previewCounts(preview: Pick<SupplierSyncPreview, "candidates" | "removals">) {
  const counts = { existing: 0, match: 0, ambiguous: 0, unmatched: 0 };
  for (const candidate of preview.candidates) counts[candidate.action] += 1;
  return { ...counts, removals: preview.removals.length };
}
