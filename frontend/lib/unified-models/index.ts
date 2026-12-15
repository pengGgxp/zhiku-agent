import { ApiError, request } from "../../app/api";
import type {
  CatalogModel, ConnectionTestResult, ConnectionWrite, MappingTestInput, MappingTestResult, MappingWrite, ModelConnection,
  ModelList, ModelListQuery, ModelMapping, ModelPriceApply, ModelPriceDraft, ModelUsage, ModelWrite, Page,
  PricePreview, PublicModelList, SearchModelDefaults, SupplierSyncApply, SupplierSyncApplyResult, SupplierSyncPreview,
} from "./types";

export type * from "./types";
export { MODEL_CAPABILITIES } from "./types";
export { ApiError } from "../../app/api";

const models = "/site/admin/unified-models";
const connections = "/site/admin/model-connections";
const mappings = "/site/admin/model-mappings";
const pathFor = (base: string, id: string) => `${base}/${encodeURIComponent(id)}`;

function write<T>(path: string, method: "POST" | "PUT" | "DELETE", body: unknown) {
  return request<T>(path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** 区分陈旧版本与其他 409（仍被引用、售价冲突需要确认等）。 */
export function isVersionConflict(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status !== 409) return false;
  const detail = error.detail;
  if (typeof detail === "object" && detail !== null && "code" in detail) {
    return ["version_conflict", "stale_version"].includes(String(detail.code));
  }
  return typeof detail === "string" && /重新加载|版本冲突|版本已变更/.test(detail);
}

export function listModels(query: ModelListQuery = {}, signal?: AbortSignal) {
  const params = new URLSearchParams();
  if (query.q?.trim()) params.set("q", query.q.trim());
  if (query.capability) params.set("capability", query.capability);
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.offset !== undefined) params.set("offset", String(query.offset));
  return request<ModelList>(params.size ? `${models}?${params}` : models, { signal });
}

export const getModel = (id: string, signal?: AbortSignal) =>
  request<CatalogModel>(pathFor(models, id), { signal });
export const getSearchModelDefaults = (signal?: AbortSignal) =>
  request<SearchModelDefaults>(`${models}/search-defaults`, { signal });
/** 保存两个独立默认项；明确传 null 解除，携带读到的版本以防覆盖并发修改。 */
export const updateSearchModelDefaults = (body: SearchModelDefaults) =>
  write<SearchModelDefaults>(`${models}/search-defaults`, "PUT", body);
export const createModel = (body: ModelWrite) => write<CatalogModel>(models, "POST", body);
export const updateModel = (id: string, body: ModelWrite & { version: number }) =>
  write<CatalogModel>(pathFor(models, id), "PUT", body);
export const previewModelPrices = (id: string, body: ModelPriceDraft) =>
  write<PricePreview>(`${pathFor(models, id)}/price-preview`, "POST", body);
export const applyModelPrices = (id: string, body: ModelPriceApply) =>
  write<CatalogModel>(`${pathFor(models, id)}/price-apply`, "POST", body);
export function listModelUsage(id: string, query: { limit?: number; offset?: number } = {}, signal?: AbortSignal) {
  const params = new URLSearchParams();
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.offset !== undefined) params.set("offset", String(query.offset));
  const path = `${pathFor(models, id)}/usage`;
  return request<Page<ModelUsage>>(params.size ? `${path}?${params}` : path, { signal });
}

export const listConnections = (signal?: AbortSignal) => request<ModelConnection[]>(connections, { signal });
export const getConnection = (id: string, signal?: AbortSignal) =>
  request<ModelConnection>(pathFor(connections, id), { signal });
export const createConnection = (body: ConnectionWrite) => write<ModelConnection>(connections, "POST", body);
export const updateConnection = (id: string, body: ConnectionWrite & { version: number }) =>
  write<ModelConnection>(pathFor(connections, id), "PUT", body);
export const deleteConnection = (id: string, version: number) =>
  write<void>(pathFor(connections, id), "DELETE", { version });
export const testConnection = (id: string, version: number) =>
  write<ConnectionTestResult>(`${pathFor(connections, id)}/test`, "POST", { version });
export const previewSupplierModels = (id: string, version: number) =>
  write<SupplierSyncPreview>(`${pathFor(connections, id)}/models/sync/preview`, "POST", { version });
export const applySupplierModels = (id: string, body: SupplierSyncApply) =>
  write<SupplierSyncApplyResult>(`${pathFor(connections, id)}/models/sync/apply`, "POST", body);

export const listMappings = (signal?: AbortSignal) => request<ModelMapping[]>(mappings, { signal });
export const getMapping = (id: string, signal?: AbortSignal) =>
  request<ModelMapping>(pathFor(mappings, id), { signal });
export const createMapping = (body: MappingWrite) => write<ModelMapping>(mappings, "POST", body);
export const updateMapping = (id: string, body: MappingWrite & { version: number }) =>
  write<ModelMapping>(pathFor(mappings, id), "PUT", body);
export const deleteMapping = (id: string, version: number) =>
  write<void>(pathFor(mappings, id), "DELETE", { version });
/** 此探测可能产生上游费用；由界面在取得管理员明确确认后调用。 */
export const testMapping = (id: string, body: MappingTestInput) =>
  write<MappingTestResult>(`${pathFor(mappings, id)}/test`, "POST", body);
export const batchMatchMappings = (body: SupplierSyncApply & { connection_id: string }) =>
  write<SupplierSyncApplyResult>(`${mappings}/batch-match`, "POST", body);

export const listPublicModels = (signal?: AbortSignal) => request<PublicModelList>("/models/available", { signal });
