import { useAdminResource } from "../admin/admin-ui";

export type VideoConfig = { sizes: string[]; seconds: number[]; first_frame: boolean; reference_image?: boolean };
type Adapter = {
  id: string; name: string; model: string; host: string; protocol: string; edit: boolean;
  specs: { size: string; seconds: number; first_frame: boolean; reference_image: boolean }[];
};
type Catalog = { adapters: Adapter[]; default: string; defaults: VideoConfig };
const path = "/site/admin/model-connections/video-adapters";

function options(adapters: Adapter[]): VideoConfig {
  const specs = adapters.flatMap(a => a.specs);
  return {
    sizes: [...new Set(specs.map(s => s.size))],
    seconds: [...new Set(specs.map(s => s.seconds))].sort((a, b) => a - b),
    first_frame: specs.some(s => s.first_frame),
    reference_image: specs.some(s => s.reference_image),
  };
}

export function VideoAdapterField({ url, model, value, change, config }: {
  url: string; model: string; value?: string; change: (id: string) => void; config?: VideoConfig | null;
}) {
  const { data, error } = useAdminResource<Catalog>(path);
  if (!data) return <p>{error || "正在读取视频模型适配器…"}</p>;
  const host = new URL(url).hostname;
  const automatic = data.adapters.find(a => a.host === host && a.model === model.trim())
    ?? data.adapters.find(a => a.id === data.default)!;
  const selected = data.adapters.find(a => a.id === value) ?? automatic;
  const limits = config ?? (selected.id === data.default ? data.defaults : null);
  const available = selected.specs.filter(s => !limits ||
    (limits.sizes.includes(s.size) && limits.seconds.includes(s.seconds)));
  const shown = available.length ? available : selected.specs;
  const imageKinds = [shown.some(s => s.first_frame) && (!available.length || limits?.first_frame !== false) && "首帧",
    shown.some(s => s.reference_image) && (!available.length || limits?.reference_image !== false) && "参考图"].filter(Boolean);
  function durations(size: string) {
    const times = shown.filter(s => s.size === size).map(s => s.seconds);
    return times.length > 2 && times.at(-1)! - times[0] === times.length - 1
      ? `${times[0]}–${times.at(-1)}` : times.join("/");
  }
  return <label className="supplier-field">视频模型适配器
    <select value={value ?? "auto"} onChange={event => change(event.target.value)}>
      <option value="auto">自动匹配 · {automatic.name}</option>
      {data.adapters.map(a => <option key={a.id} value={a.id}>{a.name} · {a.protocol === "videos_json" ? "JSON" : "multipart"}</option>)}
    </select>
    <small className="supplier-field-hint">
      {selected.edit ? "支持生成和编辑。" : imageKinds.length ? "支持文字生成。" : "仅支持文字生成。"}
      {imageKinds.length > 0 && `生成可使用${imageKinds.join("或")}。`}
      {available.length ? "生效规格：" : "与标准模型没有共同规格，请调整标准模型。适配器支持："}
      {[...new Set(shown.map(s => s.size))].map(size =>
        `${size.replace("p:", "p · ")}（${durations(size)} 秒）`).join("、")}
    </small>
  </label>;
}

export function VideoSettings({ value, change, busy }: {
  value?: VideoConfig; change: (config?: VideoConfig) => void; busy: boolean;
}) {
  const { data, error } = useAdminResource<Catalog>(path);
  if (!data) return <p>{error || "正在读取视频规格…"}</p>;
  const all = options(data.adapters);
  return <section className="unified-section">
    <div className="unified-section-heading"><h2>视频生成规格</h2><p>默认使用线路适配器的推荐规格。自定义后，工作台和 Agent 只可选择线路支持的组合。</p></div>
    <fieldset disabled={busy} className="provider-form-fields">
      <legend>规格范围</legend>
      <label><input type="checkbox" checked={!!value} onChange={e => change(e.target.checked ? data.defaults : undefined)}/>自定义可用规格</label>
      {value && <label>套用模型规格
        <select value="" onChange={e => {
          const item = data.adapters.find(a => a.id === e.target.value);
          if (item) change(options([item]));
        }}>
          <option value="">选择适配器</option>
          {data.adapters.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
      </label>}
    </fieldset>
    {value && <>
      <fieldset disabled={busy} className="provider-form-fields">
        <legend>时长</legend>
        {all.seconds.map(n => <label key={n}><input type="checkbox" checked={value.seconds.includes(n)}
          disabled={value.seconds.length === 1 && value.seconds.includes(n)} onChange={e => change({ ...value,
            seconds: e.target.checked ? [...value.seconds, n] : value.seconds.filter(v => v !== n) })}/>{n} 秒</label>)}
      </fieldset>
      <fieldset disabled={busy} className="provider-form-fields">
        <legend>画面尺寸</legend>
        {all.sizes.map(s => <label key={s}><input type="checkbox" checked={value.sizes.includes(s)}
          disabled={value.sizes.length === 1 && value.sizes.includes(s)} onChange={e => change({ ...value,
            sizes: e.target.checked ? [...value.sizes, s] : value.sizes.filter(v => v !== s) })}/>{s.replace("x", " × ").replace("p:", "p · ")}</label>)}
        <label><input type="checkbox" checked={value.first_frame} onChange={e => change({ ...value, first_frame: e.target.checked })}/>支持首帧图片</label>
        <label><input type="checkbox" checked={value.reference_image !== false} onChange={e => change({ ...value, reference_image: e.target.checked })}/>支持参考图</label>
      </fieldset>
    </>}
  </section>;
}
