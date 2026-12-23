import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Trash2 } from "lucide-react";
import { AdminLoad } from "../../admin/admin-ui";
import { Dialog } from "../../../components/ui/dialog";
import { isVersionConflict } from "../../../lib/unified-models";
import { type SupplierMapping } from "./supplier-types";
import {
  blockerAction,
  blockerLabel,
  createRequestOwner,
  impactEffect,
  impactLabel,
  removalReadiness,
  type RemovalPreview,
  type RequestOwner,
} from "./supplier-removal";
import { deleteMappingWithToken, previewMappingRemoval } from "./supplier-removal-api";

/**
 * 移除确认（#183）：先预览真实影响与阻断，确认后才带令牌删除。
 *
 * 规则来自后端契约：
 * - 有阻断时 preview_token 为 null，界面不提供任何移除或绕过入口；
 *   令牌还绑定操作者与全部影响身份，等阻断消失后必须重新预览。
 * - 有可解除影响时必须显式勾选确认，且 DELETE 带回令牌。
 * - 任何 409 都不能沿用旧预览：重新预览；若版本已被别处改动则回列表刷新。
 */
export function RemovalDialog({ mapping, close, done, stale }: {
  mapping: SupplierMapping;
  close: () => void;
  done: (message: string) => void | Promise<void>;
  stale: () => void | Promise<void>;
}) {
  const [preview, setPreview] = useState<RemovalPreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [staleVersion, setStaleVersion] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  // 旧响应不得落地：关闭弹窗、重新预览后，先前发出的请求结果一律丢弃。
  const ownerRef = useRef<RequestOwner | undefined>(undefined);
  if (!ownerRef.current) ownerRef.current = createRequestOwner();
  const owner = ownerRef.current;
  useEffect(() => () => owner.dispose(), [owner]);
  // 版本用 ref 而不是 state：预览返回的版本只作为下次请求的输入，
  // 放进依赖会让每次预览成功后再触发一次预览。
  const versionRef = useRef(mapping.version);

  const load = useCallback(async () => {
    const started = owner.begin();
    setLoading(true); setError(""); setStaleVersion(false); setPreview(null); setConfirmed(false);
    try {
      const result = await previewMappingRemoval(mapping.id, versionRef.current);
      if (!owner.owns(started)) return;
      setPreview(result);
      versionRef.current = result.version;
    } catch (caught: unknown) {
      if (!owner.owns(started)) return;
      setError(caught instanceof Error ? caught.message : "无法完成移除预览，请稍后重试");
      setStaleVersion(isVersionConflict(caught));
    } finally {
      if (owner.owns(started)) setLoading(false);
    }
  }, [mapping.id, owner]);
  useEffect(() => { void load(); }, [load]);

  async function remove() {
    if (!preview) return;
    const started = owner.begin();
    setBusy(true); setError(""); setStaleVersion(false);
    try {
      await deleteMappingWithToken(mapping.id, preview.version, preview.preview_token);
      if (!owner.owns(started)) return;
      await done(`已移除上游模型 ${mapping.model}`);
    } catch (caught: unknown) {
      if (!owner.owns(started)) return;
      setError(caught instanceof Error ? caught.message : "移除失败，请稍后重试");
      setStaleVersion(isVersionConflict(caught));
      setPreview(null);
    } finally {
      if (owner.owns(started)) setBusy(false);
    }
  }

  const readiness = preview ? removalReadiness(preview) : null;
  // 预览失效后必须重新预览才能继续，不给沿用旧结果的入口。
  const needsRepreview = preview === null && !loading && !staleVersion;
  const canDelete = Boolean(preview && readiness && !readiness.blocked
    && (!readiness.needsConfirm || confirmed) && !busy && !loading);

  return <Dialog title="移除上游模型" busy={busy || loading} onClose={close}>
    <div className="supplier-dialog">
      {error && <div className="admin-error" role="alert">
        <span>{error}</span>
        {staleVersion
          ? <button type="button" className="secondary" disabled={busy} onClick={() => void stale()}>重新加载</button>
          : <button type="button" className="secondary" disabled={busy} onClick={() => void load()}>重新预览</button>}
      </div>}

      <AdminLoad loading={loading} error="" retry={() => void load()}>
        {preview && readiness && <>
          <div className="supplier-confirm">
            <strong>将移除「{mapping.name}」（{mapping.model}）</strong>
            <ul>
              <li>移除后需要重新添加才能继续使用。</li>
              <li>标准模型、定价与历史账单不变，已有用量记录保留。</li>
              <li>若该标准模型没有其他可用线路，用户将暂时无法选择它。</li>
            </ul>
          </div>

          {readiness.blocked && <div className="supplier-dialog-section">
            <h3>暂时无法移除（{readiness.blockerTotal} 项在用）</h3>
            <ul className="supplier-removal-list">
              {preview.blockers.map((item) => <li key={item.code}>
                <span className="supplier-removal-count">{item.count}</span>
                <div>
                  <strong>{blockerLabel(item.code)}</strong>
                  <p>{blockerAction(item.code)}。</p>
                  {/* 后端给的是完整计数与你自己可见的知识库编号，可能不止几个，
                      因此默认折叠，需要时再展开定位。 */}
                  {item.library_ids?.length ? <details className="supplier-removal-clues">
                    <summary>涉及 {item.library_ids.length} 个知识库</summary>
                    <ul>
                      {item.library_ids.map((libraryId) => <li key={libraryId} className="supplier-mono">
                        {libraryId}
                      </li>)}
                    </ul>
                  </details> : null}
                </div>
              </li>)}
            </ul>
            <p className="billing-muted">处理完这些在用依赖后重新预览；本次无法直接移除。</p>
          </div>}

          {/* 有阻断时也照样列出可解除影响：管理员需要知道处理完依赖后
              这次移除究竟会动到哪些配置，而不是只看到“不能删”。 */}
          {readiness.impactTotal > 0 && <div className="supplier-dialog-section">
            {/* 用「处理」而不是「解除」：待确认历史售价只保留不动，不能说被解除。 */}
            <h3>{readiness.blocked
              ? `解除阻断后还会一并处理（${readiness.impactTotal} 项）`
              : `移除会一并处理（${readiness.impactTotal} 项）`}</h3>
            <ul className="supplier-removal-list">
              {preview.impacts.map((item) => <li key={item.code}>
                <span className="supplier-removal-count">{item.count}</span>
                <div>
                  <strong>{impactLabel(item.code)}</strong>
                  <p>{impactEffect(item.code)}。</p>
                </div>
              </li>)}
            </ul>
            {readiness.accounts > 0 && <p className="billing-muted">涉及 {readiness.accounts} 个账户的设置。</p>}
          </div>}

          {!readiness.blocked && readiness.impactTotal === 0
            && <p className="billing-muted">该线路当前没有被任何配置引用，移除不影响其它模型。</p>}

          {readiness.needsConfirm && <label className="supplier-check">
            <input type="checkbox" checked={confirmed} disabled={busy}
              onChange={(event) => setConfirmed(event.target.checked)} />
            我确认移除该线路，并接受以上处理
          </label>}
        </>}

        {needsRepreview && <p className="supplier-state">预览已失效，需要重新预览后才能继续。</p>}
      </AdminLoad>

      <div className="supplier-dialog-footer">
        <button type="button" className="secondary" disabled={busy} onClick={close}>取消</button>
        {/* 预览失效时由上方错误区给出唯一的重新预览入口，避免同一弹窗出现两个同名按钮。 */}
        {preview && <button type="button" className="secondary" disabled={busy || loading}
          onClick={() => void load()}>重新预览</button>}
        {preview && !readiness?.blocked && <button type="button" className="danger" disabled={!canDelete}
          onClick={() => void remove()}>
          {busy ? <Loader2 size={16} className="spin" /> : <Trash2 size={16} />}确认移除
        </button>}
      </div>
    </div>
  </Dialog>;
}
