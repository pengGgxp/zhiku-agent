"use client";

// 映射侧的图片传输配置（#175 / #189）。
//
// 只维护「能否按什么协议、什么规格真实调用」：
// 协议、启用生成/编辑、最多张数与参考图、已开放规格、每个操作的默认规格。
// 售价与成本价统一由标准模型的定价入口维护，这里绝不重复录入价格，
// 否则同一张图片会出现两份价格来源。
//
// 规格来自经过审核的图片能力目录：
// - 按当前模型的显式身份与协议自动匹配预设；匹配不到就保持自定义，不猜。
// - 套用预设只在管理员确认后发生，且只为已启用的操作补成本最低的基线规格，
//   不会因为选择预设而自动开放高成本组合。
// - 生成与编辑共用同一份预设和规格表，按操作页签分别勾选。

import { useEffect, useRef, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import * as Tabs from "../../components/ui/tabs";
import { Dialog } from "../../components/ui/dialog";
import { useAdminResource } from "../../app/admin/admin-ui";
import { useId } from "react";
import type { ImageConfig } from "../../app/model-types";
import {
  applyImagePreset, detachImagePreset, matchImagePreset, operationLabels, presetApplySummary,
  presetMismatchError, presetMismatches, protocolLabels, qualityCostNote, qualityLabelOf, sizeLabelOf,
  withImageDefaults, missingSpecs, type ImageOperation, type ImagePreset,
} from "./supplier-image-presets";

type Operation = ImageOperation;
type Spec = ImageConfig["specs"][number];

const keyOf = (spec: Pick<Spec, "size" | "quality">) => `${spec.size}|${spec.quality}`;
const operations = ["generate", "edit"] as const;

function rowsOf(value: ImageConfig, operation: Operation) {
  return value.specs.filter((spec) => spec.operation === operation);
}

function defaultOf(value: ImageConfig, operation: Operation) {
  return value.defaults?.[operation] ?? { size: value.default_size, quality: value.default_quality };
}

/** 空配置：既没有预设，也没有任何规格与启用操作。 */
function isUntouched(value: ImageConfig) {
  return !value.preset_id && value.specs.length === 0 && !value.generate && !value.edit;
}

export function SupplierImageConfig({ value, change, disabled, identifiers = [], isNew, generate, edit }: {
  isNew: boolean; generate: boolean; edit: boolean;
  value: ImageConfig;
  change: (value: ImageConfig) => void;
  disabled: boolean;
  /** 可用于识别模型的显式标识：上游模型 ID、标准模型键等。 */
  identifiers?: (string | null | undefined)[];
}) {
  const instanceId = useId();
  const catalog = useAdminResource<ImagePreset[]>("/site/admin/model-connections/image-presets");
  const [operation, setOperation] = useState<Operation>(generate ? "generate" : "edit");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState<{ next: ImageConfig; title: string; details: string[] } | null>(null);
  const [batchSize, setBatchSize] = useState("");
  const [batchQuality, setBatchQuality] = useState("");
  const automatic = useRef<ImageConfig | null>(null);

  const bound = catalog.data?.find((preset) => preset.id === value.preset_id) ?? null;
  const ids = value.protocol === "responses" ? [value.image_model] : identifiers;
  const targets = operations.filter((op) => op === "generate" ? generate : edit);
  const inferred = matchImagePreset(catalog.data, ids, value.protocol, targets);
  const preset = bound ?? null;
  const rows = rowsOf(value, operation);
  const currentDefault = defaultOf(value, operation);
  const sizeLabel = preset?.size_label ?? (value.protocol === "gemini" ? "宽高比" : "尺寸");
  const qualityLabel = preset?.quality_label ?? (value.protocol === "gemini" ? "分辨率" : "质量");
  const mismatch = catalog.data ? presetMismatchError(value, preset) : "";
  const canEdit = !disabled;

  // 新映射按模型与协议自动匹配预设；已有配置一律保持自定义，不在读取时写回。
  useEffect(() => {
    if (!isNew || disabled || !catalog.data || (value !== automatic.current && !isUntouched(value))) return;
    const base = automatic.current === value ? { ...detachImagePreset(value), specs: [], defaults: {},
      protocol: "openai_images" as const, generate: false, edit: false, default_size: "1024x1024", default_quality: "standard" } : value;
    const match = matchImagePreset(catalog.data, ids, base.protocol, targets)
      ?? (base.protocol === "openai_images" ? matchImagePreset(catalog.data, ids, "gemini", targets) : null);
    if (!match && value !== automatic.current) return;
    if (value.preset_id === match?.id && value.generate === generate && value.edit === edit) return;
    const next = match ? applyImagePreset({ ...base, generate, edit }, match) : base;
    automatic.current = match ? next : null;
    change(next);
  }, [catalog.data, identifiers, isNew, disabled, generate, edit, value, change]);

  function label(spec: Pick<Spec, "size" | "quality">) {
    return `${sizeLabelOf(preset, spec.size)} ${spec.size} · ${qualityLabelOf(preset, spec.quality)}`;
  }

  function confirm(next: ImageConfig, title: string, details: string[]) {
    setPending({ next, title, details });
  }

  function choosePreset(id: string) {
    setNotice("");
    if (id === (value.preset_id ?? "") && !mismatch) return;
    if (!id) {
      confirm(detachImagePreset(value), "改为自定义兼容配置", [
        "保留全部规格、默认值与启用状态；仅断开预设绑定。",
        "自定义配置按尺寸与质量字面值调用上游，请自行核对接口支持。",
      ]);
      return;
    }
    const target = catalog.data?.find((item) => item.id === id);
    if (!target) return;
    const base = !value.generate && !value.edit ? { ...value, generate, edit } : value;
    confirm(applyImagePreset(base, target), `应用 ${target.name}`, presetApplySummary(base, target));
  }

  function toggleOperation(target: Operation, checked: boolean) {
    const next = { ...value, [target]: checked } as ImageConfig;
    if (checked) setOperation(target);
    // 启用操作且已绑定预设、又没有该操作规格时，补一条成本最低的基线。
    change(checked && preset ? applyImagePreset(next, preset, [target]) : next);
  }

  function toggle(size: string, quality: string) {
    setNotice("");
    const found = rows.find((spec) => spec.size === size && spec.quality === quality);
    if (preset && found && rows.length === 1 && value[operation]) {
      setNotice("请先选择另一项规格，再移除当前默认规格。");
      return;
    }
    if (!found && value.specs.length >= 100) {
      setNotice("最多开放 100 项规格，请先移除不需要的规格。");
      return;
    }
    change(withImageDefaults(value, found
      ? value.specs.filter((spec) => spec !== found)
      : [...value.specs, { operation, size, quality, credits_per_image: null, cost_per_image: null }]));
  }

  /** 批选：按所选尺寸与质量一次补齐全组合；已存在的组合不重复添加。 */
  function addBatch() {
    setNotice("");
    if (!batchSize || !batchQuality) return;
    const target = missingSpecs(value, operation,
      sizes.filter((s) => batchSize === "*" || batchSize === s.value).map((s) => s.value),
      qualities.filter((q) => batchQuality === "*" || batchQuality === q.value).map((q) => q.value));
    if (value.specs.length + target.length > 100) {
      setNotice("最多开放 100 项规格，请先移除不需要的规格。");
      return;
    }
    if (!target.length) {
      setNotice("该尺寸与质量的组合已开放。");
      return;
    }
    const next = withImageDefaults(value, [...value.specs, ...target]);
    if (target.some((row) => qualityCostNote(row.quality))) {
      confirm(next, `开放 ${target.length} 项规格`, ["包含自动或较高档位，请核对供应商成本和模型定价。"]);
    } else change(next);
  }

  /** 把当前操作已开放的规格复制到另一个操作，共用同一份尺寸与质量。 */
  function copyToOther() {
    const other: Operation = operation === "generate" ? "edit" : "generate";
    const additions = rows.filter((spec) => !value.specs.some((item) => item.operation === other
      && keyOf(item) === keyOf(spec)))
      .map((spec) => ({ ...spec, operation: other }));
    if (!additions.length) {
      setNotice(`${operationLabels[other]}已包含相同规格。`);
      return;
    }
    if (value.specs.length + additions.length > 100) {
      setNotice("最多开放 100 项规格，请先移除不需要的规格。");
      return;
    }
    confirm(withImageDefaults(value, [...value.specs, ...additions]), `复制规格到${operationLabels[other]}`, [
      `将新增 ${additions.length} 项${operationLabels[other]}规格；默认值按新规格重新对齐。`,
      "价格在「模型定价」中按标准模型维护，复制规格不改动售价。",
    ]);
  }

  function update(index: number, patch: Partial<Spec>) {
    change(withImageDefaults(value, value.specs.map((spec, i) => i === index ? { ...spec, ...patch } : spec)));
  }

  const qualities = preset?.qualities ?? [];
  const sizes = preset?.sizes ?? [];
  const batchUnavailable = !batchSize || !batchQuality;

  return <div className="supplier-image-config" data-image-config={instanceId}>
    <div className="supplier-grid">
      <div className="supplier-field">开放的操作
        <div className="supplier-capability-picker">
          {operations.map((target) => <label key={target}>
            <input type="checkbox" checked={value[target]} disabled={!canEdit}
              onChange={(event) => toggleOperation(target, event.target.checked)} />
            {operationLabels[target]}
          </label>)}
        </div>
      </div>
      <label className="supplier-field">图片协议
        <select value={value.protocol} disabled={!canEdit}
          onChange={(event) => {
            const protocol = event.target.value as ImageConfig["protocol"];
            const next = { ...value, protocol, max_count: protocol === "openai_images" ? value.max_count : 1 };
            // 换成预设不支持的协议时同步收紧上限，避免保留无效配置。
            if (preset && !preset.protocols.includes(protocol)) {
              change(detachImagePreset(next));
              setNotice(`该预设不支持${protocolLabels[protocol]}，已改为自定义配置。`);
              return;
            }
            change(next);
          }}>
          {Object.entries(protocolLabels)
            .map(([id, text]) => <option key={id} value={id}>{text}</option>)}
        </select>
      </label>
      {value.protocol === "responses" && <label className="supplier-field">
        图片工具模型
        <input required maxLength={200} value={value.image_model ?? ""} disabled={!canEdit}
          placeholder="Responses 生图工具使用的模型名"
          onChange={(event) => change({ ...value, image_model: event.target.value })} />
      </label>}
      <label className="supplier-field">最多生成张数
        <input type="number" min={1} max={value.protocol === "openai_images" ? preset?.max_count ?? 4 : 1}
          value={value.max_count} disabled={!canEdit}
          onChange={(event) => change({ ...value, max_count: Number(event.target.value) })} />
      </label>
      <label className="supplier-field">最多参考图
        <input type="number" min={1} max={preset?.max_references ?? 8} value={value.max_references}
          disabled={!canEdit}
          onChange={(event) => change({ ...value, max_references: Number(event.target.value) })} />
      </label>
    </div>

    <div className="supplier-image-preset">
      <label className="supplier-field">图片能力预设
        <select aria-label="图片能力预设" value={value.preset_id ?? ""} disabled={!canEdit}
          onChange={(event) => choosePreset(event.target.value)}>
          <option value="">自定义兼容配置</option>
          {catalog.data?.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>
      {inferred && inferred.id !== value.preset_id && <p className="supplier-field-hint" role="status">
        当前模型与协议对应「{inferred.name}」，可选择应用；选择前不会改动现有配置。
      </p>}
      {catalog.error && <p className="supplier-field-hint" role="alert">
        预设目录暂不可用，可继续使用自定义配置。
        <button type="button" className="secondary" disabled={!canEdit}
          onClick={() => void catalog.reload()}>重新加载</button>
      </p>}
      {preset && <p className="supplier-field-hint">
        <a href={preset.source} target="_blank" rel="noreferrer">官方参数依据</a>
        <span> · 已选 {rows.length} 项，实际支持范围以供应商为准</span>
      </p>}
      {mismatch && <p className="supplier-field-hint" role="alert">
        {mismatch}。{presetMismatches(value, preset).slice(1).join("；")}
        {preset && <button type="button" className="secondary" onClick={() => choosePreset(preset.id)}>重新应用</button>}
      </p>}
    </div>

    <Tabs.Root value={operation} onValueChange={(next) => setOperation(next as Operation)}>
      <Tabs.List className="supplier-image-tabs" aria-label="图片操作规格">
        <Tabs.Trigger value="generate">图片生成规格</Tabs.Trigger>
        <Tabs.Trigger value="edit">图片编辑规格</Tabs.Trigger>
      </Tabs.List>
    </Tabs.Root>

    {!value[operation] && <p className="supplier-field-hint">
      此操作未启用；仍可先开放规格，启用后立即生效。
    </p>}

    {preset && rows.length === 0 && <p className="supplier-field-hint">
      可批量添加规格，也可逐项勾选。
    </p>}

    {preset
      ? <fieldset className="supplier-image-batch" disabled={!canEdit}>
          <legend>{operationLabels[operation]}批选规格</legend>
          <div className="supplier-image-batch-row">
            <label className="supplier-field">{sizeLabel}
              <select aria-label={`批选${sizeLabel}`} value={batchSize}
                onChange={(event) => setBatchSize(event.target.value)}>
                <option value="">请选择</option><option value="*">全部{sizeLabel}</option>
                {sizes.map((item) => <option key={item.value} value={item.value}>
                  {item.label} {item.value}
                </option>)}
              </select>
            </label>
            <label className="supplier-field">{qualityLabel}
              <select aria-label={`批选${qualityLabel}`} value={batchQuality}
                onChange={(event) => setBatchQuality(event.target.value)}>
                <option value="">请选择</option><option value="*">全部{qualityLabel}</option>
                {qualities.map((item) => <option key={item.value} value={item.value}>
                  {item.label} {qualityNote(item.value)}
                </option>)}
              </select>
            </label>
            <button type="button" className="secondary" disabled={batchUnavailable} onClick={addBatch}>
              <Plus size={15} />批量添加
            </button>
          </div>
        </fieldset>
      : <div className="supplier-image-specs">
          {rows.length === 0 && <p className="supplier-field-hint">仅使用默认规格。需要更多选择时可手动添加。</p>}
          {rows.map((spec) => {
            const index = value.specs.indexOf(spec);
            return <div className="supplier-image-spec-row" key={index}>
              <label className="supplier-field">{sizeLabel}
                <input required maxLength={40} value={spec.size} disabled={!canEdit}
                  placeholder="如 1024x1024"
                  onChange={(event) => update(index, { size: event.target.value })} />
              </label>
              <label className="supplier-field">{qualityLabel}
                <input required maxLength={40} value={spec.quality} disabled={!canEdit}
                  placeholder="如 high"
                  onChange={(event) => update(index, { quality: event.target.value })} />
              </label>
              <button type="button" className="icon-button danger" disabled={!canEdit}
                aria-label={`移除规格 ${spec.size} ${spec.quality}`} title="移除规格"
                onClick={() => toggle(spec.size, spec.quality)}><Trash2 size={16} /></button>
            </div>;
          })}
        </div>}

    {preset && <fieldset className="supplier-image-spec-options" disabled={!canEdit}>
      <legend>开放{sizeLabel}与{qualityLabel}</legend>
      {sizes.map((size) => <div className="supplier-image-spec-option" key={size.value}>
        <span className="supplier-image-size">
          <span className="supplier-image-ratio" aria-hidden="true">
            <span style={ratioBox(size.ratio)} />
          </span>
          <span>{size.label}<small>{size.value}</small></span>
        </span>
        <span className="supplier-image-qualities">
          {qualities.map((quality) => <label key={quality.value}>
            <input type="checkbox" aria-label={`${size.value} ${quality.value}`} checked={rows.some((spec) => spec.size === size.value && spec.quality === quality.value)}
              onChange={() => toggle(size.value, quality.value)} />
            {quality.label}
          </label>)}
        </span>
      </div>)}
    </fieldset>}

    <div className="supplier-footer-actions">
      {!preset && <button type="button" className="secondary" disabled={!canEdit || value.specs.length >= 100}
        onClick={() => change(withImageDefaults(value, [...value.specs, {
          operation, size: value.default_size, quality: value.default_quality,
          credits_per_image: null, cost_per_image: null,
        }]))}>
        <Plus size={15} />添加{operationLabels[operation]}规格
      </button>}
      <button type="button" className="secondary" disabled={!canEdit || rows.length === 0}
        onClick={copyToOther}>
        {operation === "generate" ? "复制到图片编辑" : "复制到图片生成"}
      </button>
    </div>

    <label className="supplier-field">{operationLabels[operation]}默认规格
      <select aria-label={`${operationLabels[operation]}默认规格`}
        value={rows.some((spec) => keyOf(spec) === keyOf(currentDefault)) ? keyOf(currentDefault) : ""}
        disabled={!canEdit || rows.length === 0}
        onChange={(event) => {
          const found = rows.find((spec) => keyOf(spec) === event.target.value);
          if (found) change({
            ...value,
            defaults: { ...value.defaults, [operation]: { size: found.size, quality: found.quality } },
          });
        }}>
        <option value="">{rows.length ? "请选择已开放的规格" : `${currentDefault.size} · ${currentDefault.quality}`}</option>
        {rows.map((spec, index) => <option key={index} value={keyOf(spec)}>{label(spec)}</option>)}
      </select>
      <span className="supplier-field-hint">
        用户不指定规格时使用此默认值
        ；价格按「模型定价」中该标准模型的图片售价结算。
      </span>
    </label>

    {notice && <p className="supplier-field-hint" role="status">{notice}</p>}

    {pending && <Dialog title={pending.title} restoreFocusSelector={`[data-image-config="${instanceId}"] select[aria-label="图片能力预设"]`}
      onClose={() => setPending(null)}>
      <div className="supplier-image-confirm">
        {pending.details.map((line, index) => <p key={index}>{line}</p>)}
      </div>
      <div className="supplier-dialog-footer">
        <button type="button" className="secondary" onClick={() => setPending(null)}>取消</button>
        <button type="button" className="primary" disabled={disabled} onClick={() => { change(pending.next); setPending(null); setNotice(""); setBatchSize(""); setBatchQuality(""); }}>
          确认修改草稿
        </button>
      </div>
    </Dialog>}
  </div>;
}

/** 比例轮廓，用于一眼分辨横竖图。 */
function ratioBox(ratio: string) {
  const [rawWidth, rawHeight] = ratio.split(":");
  const width = Number(rawWidth) || 1;
  const height = Number(rawHeight) || 1;
  return {
    width: width >= height ? 28 : undefined,
    height: width < height ? 28 : undefined,
    aspectRatio: `${width}/${height}`,
  };
}

function qualityNote(quality: string) {
  const note = qualityCostNote(quality);
  return note ? `（${note}）` : "";
}
