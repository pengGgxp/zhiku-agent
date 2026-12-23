// 移除预览与带令牌删除的传输层（#183）。
//
// 与 lib/unified-models 的同步预览同构：先 POST 预览拿 preview_token，
// 再在 DELETE 里带回令牌。后端只在无影响且无阻断时允许省略令牌。

import { request } from "../../../lib/http/api";
import type { RemovalPreview } from "./supplier-removal";

// 后端在 /site/admin/model-mappings 与 /site/admin/llm-providers 两套路由上
// 复用同一契约；供应商页只走前者，旧面板接入时再按同一形状补路径。
const mappings = "/site/admin/model-mappings";

/**
 * 请求移除影响与阻断预览。
 *
 * Args:
 *   id: 映射 ID。
 *   version: 管理员当前看到的映射版本。
 *   signal: 取消信号。
 */
export function previewMappingRemoval(id: string, version: number, signal?: AbortSignal): Promise<RemovalPreview> {
  return request<RemovalPreview>(`${mappings}/${encodeURIComponent(id)}/removal-preview`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ version }),
    signal,
  });
}

/**
 * 按预览结果移除映射；有可解除影响时必须带回预览令牌。
 *
 * Args:
 *   id: 映射 ID。
 *   version: 预览返回的版本号。
 *   previewToken: 预览令牌；无影响无阻断时可省略。
 */
export function deleteMappingWithToken(id: string, version: number, previewToken: string | null): Promise<void> {
  return request<void>(`${mappings}/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(previewToken ? { version, preview_token: previewToken } : { version }),
  });
}
