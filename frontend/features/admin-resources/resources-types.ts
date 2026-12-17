/** 能力资源四个管理页的数据契约。
 *
 * 汇总联网搜索、技能、存储、云电脑的接口返回类型，作为页面与业务组件的共享类型来源，
 * 避免各页面各自重复声明导致口径漂移。字段与后端真实接口一一对应，不臆造字段。
 */

import type { Page } from "../../app/admin/admin-ui";
import type { Policy } from "../../app/model-types";

/** 联网搜索配置（`GET/PUT /site/admin/search`）。计价规则沿用统一模型计价维度。 */
export type SearchSettings = {
  version: number;
  enabled: boolean;
  has_api_key: boolean;
  timeout_seconds: number;
  result_count: number;
  policies: Policy[];
};

/** 联网搜索测试结果（`POST /site/admin/search/test`）。 */
export type SearchTestResult = {
  completed: boolean;
  credits: number;
  result_count?: number;
  error?: string;
};

/** Skill 包内单个文件。 */
export type SkillFile = { path: string; content: string };

/** Skill 包预览审查结果。 */
export type PackageReview = {
  manifest: {
    path: string; size: number; text: boolean; readable: boolean;
    kind: "text" | "script" | "image" | "archive" | "binary"; media_type: string;
    resource?: boolean;
    archive_entries?: { path: string; size: number }[];
    archive_error?: string; blocking?: boolean; personal_notice?: string;
  }[];
  issues: string[];
  can_enable: boolean;
  has_limitations?: boolean;
};

/** Skill（`GET/POST/PUT/DELETE /site/admin/skills[/{id}]`）。 */
export type Skill = {
  id: string; name: string; description: string; markdown: string; files: SkillFile[];
  review: PackageReview; enabled: boolean; published: boolean;
  auto_install_on_signup: boolean; version: number; updated_at: string;
};

/** Skill 列表页（分页）。 */
export type SkillPage = Page<Skill>;

/** 存储连接（`GET/PUT /site/admin/storage`、`POST /site/admin/storage/test`）。 */
export type StorageConnection = {
  provider: "cos" | "oss";
  version: number; bucket: string; region: string;
  has_secret_id: boolean; has_secret_key: boolean;
  secret_id_masked: string; active: boolean; tested: boolean; test_result: string | null;
};

/** 存储连接集合。 */
export type StorageConnections = {
  active_provider: "cos" | "oss" | null;
  connections: StorageConnection[];
};

/** 云电脑配置（`GET/PUT /site/admin/cloud-computer`、`POST /site/admin/cloud-computer/check`）。 */
export type CloudComputerSettings = {
  version: number; enabled: boolean; has_api_key: boolean; region: string; template: string;
  specification: string; credits_per_minute: number | null; idle_seconds: number;
  max_seconds: number; blocked_hosts: string[]; oss_role_arn: string;
};

/** 云电脑连接检查结果。 */
export type CloudComputerCheckResult = { connected: boolean; template_verified: boolean };

export type { Page } from "../../app/admin/admin-ui";
