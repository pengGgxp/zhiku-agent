import { type CatalogModel } from "../../../lib/unified-models";

export function StandardModelSelect({ models, value, suggested, disabled, change }: {
  models: Iterable<CatalogModel>;
  value: string;
  suggested?: string[];
  disabled?: boolean;
  change: (value: string) => void;
}) {
  const candidates = Array.from(models);
  const hints = new Set(suggested);
  const options = (items: CatalogModel[]) => items.map((item) =>
    <option key={item.id} value={item.id}>{item.name}（{item.model_key}）</option>);
  return <label className="supplier-field">绑定标准模型
    <select required value={value} disabled={disabled} onChange={(event) => change(event.target.value)}>
      <option value="">请选择标准模型</option>
      {hints.size > 0
        ? <><optgroup label="匹配线索">{options(candidates.filter((item) => hints.has(item.id)))}</optgroup>
          <optgroup label="其他标准模型">{options(candidates.filter((item) => !hints.has(item.id)))}</optgroup></>
        : options(candidates)}
    </select>
  </label>;
}
