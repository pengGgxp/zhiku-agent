import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { testMapping, type MappingTestResult } from "../../../lib/unified-models";
import { capabilityLabel, type SupplierMapping } from "./supplier-types";

/**
 * 能力的真实调用诊断。
 *
 * 会发送一次固定、低用量的上游请求，可能产生费用；因此必须先勾选确认，
 * 并且同一配置使用同一 request_id，避免重复点击造成重复计费。
 */
export function CapabilityDiagnostic({ mapping, disabled, blocked }: {
  mapping: SupplierMapping; disabled: boolean; blocked: string;
}) {
  const capabilities = mapping.effective_capabilities ?? [];
  const [capability, setCapability] = useState(capabilities[0] ?? "chat");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<MappingTestResult | null>(null);
  const [error, setError] = useState("");
  const requestId = useRef<string>("");

  useEffect(() => {
    // 每个映射单独一个稳定请求标识，切换映射时重置。
    requestId.current = crypto.randomUUID();
    setResult(null); setError(""); setConfirmed(false);
  }, [mapping.id, mapping.version]);

  async function run() {
    if (!confirmed) return;
    setBusy(true); setError("");
    try {
      setResult(await testMapping(mapping.id, {
        version: mapping.version,
        connection_version: mapping.connection_version,
        capability: capability as Parameters<typeof testMapping>[1]["capability"],
        request_id: requestId.current,
        confirm_paid: true,
      }));
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : "测试未能完成，请稍后重试");
    } finally { setBusy(false); }
  }

  return <div className="supplier-dialog-section">
    <h3>能力测试</h3>
    <p>
      会向该上游模型发送一次最小请求，验证能力配置是否可用。
      此操作可能产生供应商费用，且同一请求标识只计费一次。
    </p>
    {blocked && <p className="supplier-field-hint">{blocked}。保存并启用后可测试。</p>}
    <div className="supplier-grid">
      <label className="supplier-field">测试能力
        <select value={capability} disabled={disabled || busy || Boolean(blocked)}
          onChange={(event) => setCapability(event.target.value as typeof capability)}>
          {capabilities.length === 0 && <option value="">无可用能力</option>}
          {capabilities.map((item) => <option key={item} value={item}>{capabilityLabel(item)}</option>)}
        </select>
      </label>
      <div className="supplier-field">
        费用确认
        <label className="supplier-check">
          <input type="checkbox" checked={confirmed} disabled={disabled || busy || Boolean(blocked)}
            onChange={(event) => setConfirmed(event.target.checked)} />
          我知道这次测试可能产生上游费用
        </label>
      </div>
    </div>
    <div className="supplier-footer-actions">
      <button type="button" className="secondary"
        disabled={disabled || busy || !confirmed || Boolean(blocked) || !capabilities.length}
        onClick={() => void run()}>
        {busy ? <Loader2 size={16} className="spin" /> : null}{busy ? "正在测试" : "开始测试"}
      </button>
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
    {result && <div className="supplier-diagnostic" data-ok={result.ok ? "true" : "false"} role="status">
      <strong>{result.ok ? "能力测试通过" : "能力测试未通过"}</strong>
      <dl>
        <div><dt>能力</dt><dd>{capabilityLabel(result.capability)}</dd></div>
        <div><dt>耗时</dt><dd>{result.latency_ms} ms</dd></div>
      </dl>
      {result.error_message && <span>{result.error_message}</span>}
    </div>}
  </div>;
}
