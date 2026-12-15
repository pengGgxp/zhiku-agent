"use client";

// 映射侧的图片传输配置（#175）。
//
// 只维护“能否按什么协议、什么规格真实调用”：
// 协议、启用生成/编辑、最多张数与参考图、已开放规格、每个操作的默认规格。
// 售价与成本价统一由标准模型的定价入口维护，这里绝不重复录入价格，
// 否则同一张图片会出现两份价格来源。

import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import * as Tabs from "../../components/ui/tabs";
import type { ImageConfig } from "../../app/model-types";

type Operation = "generate" | "edit";
type Spec = ImageConfig["specs"][number];

const operationLabels: Record<Operation, string> = { generate: "图片生成", edit: "图片编辑" };
const protocolLabels: Record<ImageConfig["protocol"], string> = {
  openai_images: "OpenAI Images",
  responses: "Responses 原生生图",
  gemini: "Gemini 原生",
};

const keyOf = (spec: Pick<Spec, "size" | "quality">) => `${spec.size}|${spec.quality}`;

/** 规格变更后同步默认值，避免默认规格指向已被移除的项。 */
function withSpecs(value: ImageConfig, specs: Spec[]): ImageConfig {
  const defaults = { ...value.defaults };
  for (const operation of ["generate", "edit"] as const) {
    const current = defaults[operation] ?? { size: value.default_size, quality: value.default_quality };
    const rows = specs.filter((spec) => spec.operation === operation);
    const next = rows.find((spec) => keyOf(spec) === keyOf(current)) ?? rows[0];
    if (next) defaults[operation] = { size: next.size, quality: next.quality };
    else delete defaults[operation];
  }
  return { ...value, specs, defaults };
}

export function SupplierImageConfig({ value, change, disabled }: {
  value: ImageConfig;
  change: (value: ImageConfig) => void;
  disabled: boolean;
}) {
  const [operation, setOperation] = useState<Operation>("generate");
  const [notice, setNotice] = useState("");
  const rows = value.specs.filter((spec) => spec.operation === operation);
  const currentDefault = value.defaults?.[operation] ?? { size: value.default_size, quality: value.default_quality };

  function toggleOperation(target: Operation, checked: boolean) {
    const next = { ...value, [target]: checked } as ImageConfig;
    if (checked) setOperation(target);
    change(next);
  }

  function toggle(size: string, quality: string) {
    setNotice("");
    const found = rows.find((spec) => spec.size === size && spec.quality === quality);
    if (!found && value.specs.length >= 100) {
      setNotice("最多开放 100 项规格，请先移除不需要的规格。");
      return;
    }
    change(withSpecs(value, found
      ? value.specs.filter((spec) => spec !== found)
      : [...value.specs, { operation, size, quality, credits_per_image: null, cost_per_image: null }]));
  }

  function update(index: number, patch: Partial<Spec>) {
    change(withSpecs(value, value.specs.map((spec, i) => i === index ? { ...spec, ...patch } : spec)));
  }

  return <div className="supplier-image-config">
    <div className="supplier-grid">
      <div className="supplier-field">开放的操作
        <div className="supplier-capability-picker">
          {(["generate", "edit"] as const).map((target) => <label key={target}>
            <input type="checkbox" checked={value[target]} disabled={disabled}
              onChange={(event) => toggleOperation(target, event.target.checked)} />
            {operationLabels[target]}
          </label>)}
        </div>
      </div>
      <label className="supplier-field">图片协议
        <select value={value.protocol} disabled={disabled}
          onChange={(event) => {
            const protocol = event.target.value as ImageConfig["protocol"];
            change({ ...value, protocol, max_count: protocol === "openai_images" ? value.max_count : 1 });
          }}>
          {Object.entries(protocolLabels).map(([id, label]) =>
            <option key={id} value={id}>{label}</option>)}
        </select>
      </label>
      {value.protocol === "responses" && <label className="supplier-field">图片工具模型
        <input required maxLength={200} value={value.image_model ?? ""} disabled={disabled}
          placeholder="Responses 生图工具使用的模型名"
          onChange={(event) => change({ ...value, image_model: event.target.value })} />
      </label>}
      <label className="supplier-field">最多生成张数
        <input type="number" min={1} max={value.protocol === "openai_images" ? 4 : 1} value={value.max_count}
          disabled={disabled}
          onChange={(event) => change({ ...value, max_count: Number(event.target.value) })} />
      </label>
      <label className="supplier-field">最多参考图
        <input type="number" min={1} max={8} value={value.max_references} disabled={disabled}
          onChange={(event) => change({ ...value, max_references: Number(event.target.value) })} />
      </label>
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

    <div className="supplier-image-specs">
      {rows.length === 0 && <p className="supplier-field-hint">尚未开放任何规格。可手动添加尺寸与质量。</p>}
      {rows.map((spec) => {
        const index = value.specs.indexOf(spec);
        return <div className="supplier-image-spec-row" key={index}>
          <label className="supplier-field">尺寸
            <input required maxLength={40} value={spec.size} disabled={disabled}
              placeholder="如 1024x1024"
              onChange={(event) => update(index, { size: event.target.value })} />
          </label>
          <label className="supplier-field">质量
            <input required maxLength={40} value={spec.quality} disabled={disabled}
              placeholder="如 high"
              onChange={(event) => update(index, { quality: event.target.value })} />
          </label>
          <button type="button" className="icon-button danger" disabled={disabled}
            aria-label={`移除规格 ${spec.size} ${spec.quality}`} title="移除规格"
            onClick={() => toggle(spec.size, spec.quality)}><Trash2 size={16} /></button>
        </div>;
      })}
    </div>

    <div className="supplier-footer-actions">
      <button type="button" className="secondary" disabled={disabled || value.specs.length >= 100}
        onClick={() => change(withSpecs(value, [...value.specs, {
          operation, size: value.default_size, quality: value.default_quality,
          credits_per_image: null, cost_per_image: null,
        }]))}>
        <Plus size={15} />添加{operationLabels[operation]}规格
      </button>
    </div>

    <label className="supplier-field">{operationLabels[operation]}默认规格
      <select aria-label={`${operationLabels[operation]}默认规格`}
        value={rows.some((spec) => keyOf(spec) === keyOf(currentDefault)) ? keyOf(currentDefault) : ""}
        disabled={disabled || rows.length === 0}
        onChange={(event) => {
          const found = rows.find((spec) => keyOf(spec) === event.target.value);
          if (found) change({
            ...value,
            defaults: { ...value.defaults, [operation]: { size: found.size, quality: found.quality } },
          });
        }}>
        <option value="">请选择已开放的规格</option>
        {rows.map((spec, index) => <option key={index} value={keyOf(spec)}>
          {spec.size} · {spec.quality}
        </option>)}
      </select>
      <span className="supplier-field-hint">
        用户不指定规格时使用此默认值；价格按「模型定价」中该标准模型的图片售价结算。
      </span>
    </label>
    {notice && <p className="supplier-field-hint" role="alert">{notice}</p>}
  </div>;
}