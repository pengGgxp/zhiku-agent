# 模型管理与定价管理（#173、#175）

## 知识库检索费用

经济模式不产生向量化或模型重排请求、预留或扣款。OCR、存储、回答生成等仍按各自规则计费。只检索经济文档时，即使同库已有智能文档也不会调用这两种能力。

升级预估按现有切片的 Token 估算量或请求批数、当前售价与工作空间倍率计算，不预留积分。确认后才创建索引任务，不重复解析或收取 OCR 费用。托管模型按实际调用和用量结算；重试复用已完成批次，结果未知时先核对。历史环境线路沿用原计价规则。后续智能检索的查询向量化与模型重排不包含在本次升级预估中。

## 标准模型与供应商映射

标准模型与供应商映射分别管理。每条映射以 `model_id` 关联一个标准模型；不同供应商的不同上游 ID 可以关联同一个标准模型。创建映射未指定 `model_id` 时，系统以提交的名称新建标准模型，使用已有平台价格模板中的 Chat 价作为初始值；更新时省略 `model_id` 则保留原绑定。没有可用价格时，可先建立停用的映射，再补齐定价并启用。

## 价格与结算

- 用户价由标准模型销售基准价 × 标准模型销售倍率 × 账户倍率计算。Chat 分输入、缓存输入和输出；生成、编辑、Embedding 和 Rerank 分别定价。待确认的旧映射售价已是生效价，只应用账户倍率。
- 供应商连接的默认**成本倍率**初始为 `1`。映射倍率非空时覆盖默认值，`null` 清空并继承，省略更新字段保留原值；显式 `0` 是零成本，不是用户免费。正常成本使用模型独立基础成本（缺项回退销售基准价）乘该倍率；迁移保留的独立图片成本不再乘倍率。
- 预先冻结用户报价，按实际成功用量结算；切换供应商不改变冻结售价。成本供内部核算和路由排序，历史请求、快照和账单不重新定价。详细计量单位见[统一模型契约](unified-models.md)。

## 管理 API

`/site/admin/model-mappings`（兼容 `/site/admin/llm-providers`）及批量新增接口可传 `model_id`，返回 `model_id`、`model_name`。映射不接受用户售价。统一售价使用 `/site/admin/unified-models/{id}/price-preview` 和 `/site/admin/unified-models/{id}/price-apply`；如有旧价冲突，必须传当前预览 token 和 `confirm_price_conflicts: true`。

以下为原 Chat 定价兼容接口，不覆盖完整的统一模型价目：

| 方法及路径（`/site/admin/model-pricing` 下） | 数据 |
| --- | --- |
| `GET` 根路径 | `models`（Chat 基准价）、`connections`（默认成本倍率）、`mappings`（关联、覆盖、Chat 成本预览） |
| `PUT /models/{id}` | `version`、`policies`（完整的三个 Chat 计价项）；未确认的旧 Chat 售价冲突返回 `409` |
| `PUT /connections/{id}` | `version`、`default_multiplier` |
| `PUT /mappings/{id}` | `version`、`multiplier_override`（显式 `null` 清空） |
| `POST /preview` | `model_id`、`connection_id`，可选 `mapping_id`、`policies`、`default_multiplier`、`multiplier_override`；`effective_prices` 为 Chat 基准价乘供应商倍率的兼容成本预览，不是用户售价，也不含独立成本覆盖 |

存在 `mapping_id` 且省略覆盖字段时，预览使用现有的覆盖倍率；显式传 `null` 则预览继承。`model_id` 和 `connection_id` 可指向拟更换的模型和供应商。倍率接受 `0–1000`、最多四位小数；使用十进制字符串提交和读取金额。写接口按各配置的 `version` 拒绝过期修改。

## 迁移与回退

`0084_catalog_model_pricing` 建立共享模型关联。`0089_unified_model_contract` 保留已有模型与映射 ID，将可无损合并的旧售价迁到标准模型，异价保留在 `legacy_prices`，原图片成本保留在 `legacy_cost_prices`。待确认的映射允许停用，但不能改绑；成功确认统一售价只清除旧售价覆盖，不清除旧成本。

升级或回退前先备份并排空旧版 API/Worker，不在版本混用时结算新快照。降级按[统一模型契约](unified-models.md#既有售价迁移)的无损条件执行，不能通过删除新报价、历史账务或向量来强行回退。迁移不替站点激活另一种计费模式。

带待确认旧售价的映射可以在[移除预览](unified-models.md#移除预览与确认)中确认归档。移除确认不应用标准售价，不删除旧售价或成本，也不重写已冻结报价和历史账单。已经归档的数据另受 [`0091` 回退保护](unified-models.md#供应商归档迁移与回退)。

## models.dev 公开价格导入

`GET /site/admin/model-pricing/import/models.dev` 会实时抓取公开目录，并返回 provider、模型名称与上游 ID、能力（`modalities`）、上下文/输出上限、原始 USD/M 报价、抓取时间和内容哈希版本。临时网络失败时才返回内存缓存，并明确 `cached`、`stale`、`age_seconds` 和错误，不把缺失报价写成免费。

管理员先用 `POST /site/admin/model-pricing/import/preview` 携带 `source_version` 和可选 `model_ids` 预览，再显式选择 `new` 或 `update` 调用 `POST /site/admin/model-pricing/import/apply`。应用前会重新抓取并校验源版本、共享模型版本；冲突只跳过，不覆盖新修改。导入只更新所选 `CatalogModel` 的基准价和来源元数据，不创建或启用供应商映射，不修改供应商倍率、别名或历史账单。

单次应用最多 500 个模型；更大的选择应由管理界面分批提交。每批都是独立事务：若源或参考套餐在后续批次变化，服务端返回 409，之前已成功提交的批次不会回滚；调用方必须向管理员展示实际已提交批次数量，不能把分批过程伪报为全量原子回滚。

价格换算固定 USD=CNY 1:1，无汇率、利润或手续费。每元积分沿用充值套餐目录中 `reference_package` 的最大 `credits_per_yuan`。原始价格是每百万 Token：后端统一先尝试每 1000 Token 的积分值；若四位小数无法精确表示，再使用每 1,000,000 Token 的单位；两者都无法在既有四位小数/上限内精确表示时返回 `precision_overflow`。预览和应用共用同一换算函数，`after` 直接返回管理页使用的 `policies`，前端不重复计算。

不可同步项会保留原模型并标记原因，包括缺价、精度溢出、别名或版本冲突、`legacy_price_conflict` 等。导入不能替代旧售价确认；覆盖手动定价须明确授权。更新只影响所选模型的 Chat 基准价和来源信息，不覆盖其他能力的价目。
