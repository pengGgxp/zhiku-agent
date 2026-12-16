# 管理中心概览、用量与消费 API

适用阶段一的数据契约、阶段三的模型详情与概览、阶段四的全站用量和消费。以下均为只读 `GET /site/admin/…`，复用站点管理员权限；未登录 `401`，登录但无权限 `403`。不修改或回填计费、账户授权及历史；不返回原始快照、任意元数据、幂等键、联系方式、密钥、请求或响应内容。积分用十进制字符串，绝不用二进制浮点。时间使用 ISO 8601；`from_date`（含）与 `to_date`（不含）如有传入必须带时区，转换为 UTC；倒置或相等窗口 `422`。未给出的边界不设限制。

## `GET /site/admin/operations/overview`

保留原 `/site/admin/overview`，新接口在 `accounts` 内复用其 `users_total / users_registered_30d / users_unverified / users_suspended`。新接口还返回：

- `today`: `from_date / to_date / timezone`，按 UTC 自然日截至本次查询时间；`active_accounts` 为窗口内成功登入（含注册并登入）或有正计量用量的去重账号数，`metered_active_accounts` 仅计后者。两者都不是在线人数或无计量的全站访问量；`model_calls` 是已记录的模型计量调用数（与下文口径相同）；`consumed_credits` 是今日账本实际消费积分；`model_usage` 和 `measurement_gaps` 是同窗口模型用量聚合与异常计数（见下文）。时间与覆盖不同，不能用全站账本扣款减模型成本计算全站毛利。
- `model_readiness`: `total / ready / partial / blocked`，复用模型中心站点级就绪判定，**不等于特定账户授权、上游可达性或实时健康**。
- `todos[]`: `{key, count, href}`。可确认的待办：`pending_feedback`（待处理反馈）、`image_review`（不确定或保存失败的图片任务）、`pending_settlements`（待扣记录）、`blocked_models`（未就绪模型，含部分就绪）。零表示来源中没有对应记录。
- `services[]`: `{key, configuration_status, runtime_status, href}`。`configuration_status` 为 `configured / disabled / incomplete / unknown`；`runtime_status` 为 `unknown`，本接口不发起外部探测、不把配置成功或旧测试当作健康。覆盖 `model_serving / web_search / storage / payments / cloud_computer`；生效配置无证据时返回 `unknown`，而不是虚构在线、故障或未启用。
- `recent_changes[]`: 最近十条保留期内已成功的配置变更，`{id, action, target_type, target_id, created_at}`。不返回审计详情、操作人或来源 IP；没有记录返回空数组。

## `GET /site/admin/model-usage` / `GET /site/admin/model-usage/events`

两个接口支持 `from_date`、`to_date`、`model_id`（冻结标准模型 UUID）、`limit`（默认 50、范围 1–200）、`offset`（默认 0）；不指定模型时包括不能可靠归属标准模型的旧模型用量，保留 `model_id: null` 组。模型归属只用记录中的冻结 ID，不从当前线路反查，不把旧映射 UUID 当成标准模型。窗口按用量事件写入时间筛选，结算状态以读取时实际账本/待扣记录为准；后来补扣按后来入账时间进入消费流水，不移动原用量时间。

- 汇总响应 `{summary, measurement_gaps, items, total, limit, offset}`；`summary` 汇总全部匹配范围，不受分页影响；`items[]` 为 `{model_id, model_name, ...聚合对象}`，按用量事件量降序、模型 ID 排序（无归属组同量时置后）；`total` 是模型分组数。`model_name` 仅为当前目录名称，不影响历史归属、价格或成本。`measurement_gaps: {usage_missing, outcome_unknown}` 独立统计已有的用量缺失和调用结果未确认快照，按授权快照创建时间及其冻结模型筛选；这些记录不冒充实际用量、结算或成本，零也不表示所有调用都有可核实凭据。
- 明细响应 `{items, total, limit, offset}`；`total` 是用量事件数，按 `created_at DESC, id DESC` 排序。每条 `{id, account_id, request_id, model_id, capability, units, unit, spec_key, credits, cost_credits, gross_margin_credits, mapping_id, connection_id, line_status, line_archived_at, settlement_status, settlement_source, ledger_entry_id, created_at}`。`credits` 是冻结的事件分摊额，不保证已扣；`cost_credits` 只从已保存的实测成本读取；`gross_margin_credits` 仅在成本已知且该笔已结算时返回，否则为 `null`。`unit/spec_key` 仅取可识别的冻结计量信息。线路定位 ID 使用冻结快照，`line_status` 为 `active / archived / unknown`，只读取当前是否归档而不使用当前线路的价、归属或连接重写历史。`line_archived_at` 仅归档时有值；历史线路端点是否能打开取决于其已有权限和归档语义。旧 `GET /site/admin/unified-models/{id}/usage` 保留存在性检查、冻结模型筛选和旧返回键，共用安全明细；支持新时间筛选的详情使用本节 `/model-usage/events`。
- 聚合对象为 `{events, model_calls, usage_units, settled_events, pending_events, unknown_events, settled_credits, pending_credits, unknown_credits, cost_covered_events, settled_without_cost_events, covered_settled_credits, covered_cost_credits, covered_gross_margin_credits}`。`usage_units[]` 为 `{capability, unit, spec_key, units}`，按能力、冻结计量单位及规格各自合计，不能跨单位直接相加。前三类结算状态互斥；`unknown_credits` 是无法确认扣款状态的事件分摊，不是扣款；覆盖指标仅汇总**同一批已结算且有冻结成本**的事件，完全无覆盖时三个 `covered_*_credits` 为 `null`，显式零不视为缺成本。`model_calls` 仅按有正用量的模型计量记录统计，聊天同一实际调用的输入、缓存和输出只计一次，其他模型按各自计量事件统计，不报未被计量的上游尝试、不把单位数相加当调用数。无模型 ID 或缺少计量凭据的数据不冒充某模型数据；目前不覆盖未产生用量事件的请求/尝试，不能把零报告成「没有调用过」。
- `settlement_status`: `settled / pending / unknown`。通过业务产生的确定性账本关联证明扣款（`settlement_source: ledger`，可共享一条实际账本但不得重复累计账本金额）；已知结算协议下的合法免扣事件用 `zero_charge`，并非看到零就认定已结算；明确待扣记录用 `pending_request`，其余用 `unknown`。缺记录、对不上、关联冲突时不可默认已结算，也不拿现在的售价/成本来回算。

## `GET /site/admin/consumption`

支持上述时间、`model_id`、分页参数，以及 `account_id`。窗口按真实账本入账时间；仅列实际消费借记（`usage_settlement`、`storage_package_purchase`），不含预留/释放、充值、赠送、人工调账或待扣。响应 `{items, total, limit, offset, consumed_credits}`，金额是全部匹配范围的消费正数。条目 `{id, account_id, kind, amount, balance_after, capability, request_id, model_ids, created_at}`；`kind` 区分两种账本类型，`amount` 保留账本负数符号；关联不可可靠确认时允许 `capability / request_id: null` 或 `model_ids: []`，未加模型筛选仍保留真实流水。模型筛选匹配冻结事件归属，整笔流水出现一次（可能同时包含其他模型或联网工具），**不能把筛选后的整笔金额当作该模型独占收入**，模型分摊使用用量汇总。排序 `created_at DESC, id DESC`。明细只返回白名单字段。

## 验收边界

用隔离数据库和现有站点身份校验角色、时间/模型过滤及稳定分页；消费只出真实记录，聊天多个指标不重复汇总一次扣款；缺债务或账本不报已结算，未知成本不报零，显式零可见，改价和归档后冻结值不变。服务状态不发上游请求；普通用户原用量、余额、支付及权限接口语义不变。
