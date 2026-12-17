/** 能力资源四个管理页的真实接口调用。
 *
 * 全部直接对接现有后端路由，不新增后端、不改变请求模型。保存/测试等写操作沿用
 * `app/api.ts` 的 `request`，由其统一处理超时、鉴权、错误码与冲突（409）回执。
 */

import { request } from "../../app/api";
import { json } from "../../app/admin/admin-ui";
import { policyPayload } from "../../app/model-types";
import type {
  CloudComputerCheckResult, CloudComputerSettings, PackageReview, SearchSettings,
  SearchTestResult, Skill, SkillFile, SkillPage, StorageConnection, StorageConnections,
} from "./resources-types";

/** 联网搜索：读取配置。 */
export const fetchSearchSettings = () => request<SearchSettings>("/site/admin/search");

/**
 * 保存联网搜索配置。
 *
 * Args:
 *   settings: 已剔除 `has_api_key` 的可保存配置。
 *   apiKey: 本次要写入的密钥；为空表示保留原密钥。
 *   clearApiKey: 是否在保存时清除已存密钥。
 *
 * Returns:
 *   服务端返回的完整配置。
 */
export const saveSearchSettings = (settings: Omit<SearchSettings, "has_api_key">, apiKey: string, clearApiKey: boolean) =>
  request<SearchSettings>("/site/admin/search",
    json({ ...settings, policies: settings.policies.map(policyPayload), api_key: apiKey || null, clear_api_key: clearApiKey }, "PUT"));

/**
 * 测试联网搜索。固定 `request_id` 避免重复计费。
 *
 * Args:
 *   version: 当前配置版本，用于版本校验。
 *   requestId: 本次测试的请求标识，幂等。
 *
 * Returns:
 *   测试结果与本次消费积分。
 */
export const testSearch = (version: number, requestId: string) =>
  request<SearchTestResult>("/site/admin/search/test", json({ version, request_id: requestId }));

/** 读取 Skill 列表（分页 + 筛选）。 */
export const fetchSkills = (query = "") =>
  request<SkillPage>(`/site/admin/skills${query ? `?${query}` : ""}`);

/** 读取单个 Skill。 */
export const fetchSkill = (id: string) => request<Skill>(`/site/admin/skills/${id}`);

/** 新建 Skill。 */
export const createSkill = (body: Partial<Skill>) =>
  request<Skill>("/site/admin/skills", json(body, "POST"));

/** 保存（含上架/下架）Skill；保存时带版本号用于冲突校验。 */
export const saveSkill = (id: string, body: Partial<Skill>, version: number) =>
  request<Skill>(`/site/admin/skills/${id}`, json({ ...body, version }, "PUT"));

/** 删除 Skill。 */
export const deleteSkill = (id: string, version: number) =>
  request<Skill>(`/site/admin/skills/${id}`, json({ version }, "DELETE"));

/** 检查 Skill 文件包是否可上架。 */
export const reviewSkillPackage = (markdown: string, files: SkillFile[]) =>
  request<PackageReview>("/site/admin/skills/review", json({ markdown, files }));

/** 读取存储连接集合。 */
export const fetchStorageConnections = () => request<StorageConnections>("/site/admin/storage");

/** 保存存储连接配置。 */
export const saveStorageConnection = (provider: "cos" | "oss", body: Partial<StorageConnection>) =>
  request<StorageConnection>("/site/admin/storage", json({ ...body, provider }, "PUT"));

/** 测试存储连接；返回连接信息与 `success` 结果标识。 */
export const testStorageConnection = (provider: "cos" | "oss", version: number) =>
  request<StorageConnection & { success?: boolean }>("/site/admin/storage/test", json({ provider, version }, "POST"));

/** 读取云电脑配置。 */
export const fetchCloudComputerSettings = () => request<CloudComputerSettings>("/site/admin/cloud-computer");

/** 保存云电脑配置；禁止访问域名按原有语义去除首尾空白并丢弃空行。 */
export const saveCloudComputerSettings = (body: Omit<CloudComputerSettings, "has_api_key">, apiKey: string, clearApiKey: boolean) =>
  request<CloudComputerSettings>("/site/admin/cloud-computer",
    json({ ...body, blocked_hosts: (body.blocked_hosts ?? []).map(host => host.trim()).filter(Boolean), api_key: apiKey || null, clear_api_key: clearApiKey }, "PUT"));

/** 检查云电脑连接（不启动收费环境）。 */
export const checkCloudComputer = () =>
  request<CloudComputerCheckResult>("/site/admin/cloud-computer/check", json({}));
