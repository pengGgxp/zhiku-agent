# 模型管理与定价管理（#173）

模型管理中的每条配置仍是一条供应商映射：供应商连接、上游模型 ID、协议与能力保持原有含义。映射关联一个共享模型（`model_id`），不同供应商的不同上游 ID 可以关联同一个共享模型。创建映射未指定 `model_id` 时，系统按名称建立共享模型，使用已有平台价格模板中的模型项作为初始值；修改映射未提供 `model_id` 时保留原绑定。没有完整价格模板时，可先建立停用的映射，再补齐定价并启用。

## 价格与结算

- 每个共享模型只维护一组基准价：输入、缓存输入、输出。三个计费项分别保留其计费单位大小。已有图片规格价、OCR、Embedding、搜索和账户倍率规则不变。
- 每个供应商连接的默认倍率初始为 `1`。覆盖倍率是单条映射的配置；非空直接代替默认倍率，清空（`null`）立即恢复继承。显式 `0` 表示零价，不等同于清空，仍须提供完整的基准价。
- 生效单价为该项基准价 × 映射实际倍率；预览展示原计费单位下的准确十进制结果，不按账本精度提前舍入。在已有共享计费模式中，新请求冻结基准价、计费单位、实际倍率及版本。结算按用量计算精确分数，并保留原来的账户倍率及按请求总额一次舍入（四位小数）；历史请求和账单不重新定价。

## 管理 API

既有 `/site/admin/llm-providers` 及批量新增接口可传 `model_id` 绑定共享模型，返回 `model_id`、`model_name`。原来写单条映射价的 `PUT /site/admin/llm-providers/{id}/pricing` 和映射写入中的 `policies` 移除，统一从定价管理修改：

| 方法及路径（`/site/admin/model-pricing` 下） | 数据 |
| --- | --- |
| `GET /` | `models`（基准价）、`connections`（默认倍率）、`mappings`（关联、覆盖、生效价） |
| `PUT /models/{id}` | `version`、`policies`（完整三个项目，每项保留 `capability`、`unit`、`unit_size`、`credits_per_unit`、`enabled`） |
| `PUT /connections/{id}` | `version`、`default_multiplier` |
| `PUT /mappings/{id}` | `version`、`multiplier_override`（显式 `null` 清空） |
| `POST /preview` | `model_id`、`connection_id`，可选 `mapping_id`、`policies`、`default_multiplier`、`multiplier_override`；返回 `effective_multiplier`、`effective_prices`，不修改配置 |

存在 `mapping_id` 且省略覆盖字段时，预览使用映射现有的覆盖倍率；显式传 `null` 则预览继承。`model_id` 和 `connection_id` 可指向拟更换的模型和供应商，用于保存前核对生效价。倍率接受 `0–1000`、最多四位小数，推荐提交十进制字符串；生效价和倍率在响应中返回精确十进制字符串。写接口按各配置的 `version` 拒绝过期修改。

## 迁移与回退

`0084_catalog_model_pricing` 为每条旧映射独立创建共享模型，原样复制旧价格、单位、启用状态及来源版本，保留原映射和所有关联 ID；已有供应商默认 `1×`、映射无覆盖。迁移不通过名称或别名猜测同一模型，也不动账单、价格快照或既有计费开关。只有管理员显式调整绑定或定价时才改变相应的未来价格；请在重绑旧映射前核对其价格。重绑不会删除旧共享模型，可以重新选择旧绑定。

回退到 `0083_skill_presets` 会将映射的**生效价**展开到旧结构，失去共享关联和倍率配置，但不重写账务。若当前生效价无法用旧结构最多四位小数、原有价格上限精确表示，回退会中止而不是四舍五入。部署或回退时应按既有流程备份并排空旧版 API/Worker；不要在版本混用时结算新的价格快照。仍保留旧工作区定价模式及其既有切换流程，本次数据迁移不替站点激活另一种计费模式。

## models.dev 公开价格导入

`GET /site/admin/model-pricing/import/models.dev` 会实时抓取公开目录，并返回 provider、模型名称与上游 ID、能力（`modalities`）、上下文/输出上限、原始 USD/M 报价、抓取时间和内容哈希版本。临时网络失败时才返回内存缓存，并明确 `cached`、`stale`、`age_seconds` 和错误，不把缺失报价写成免费。

管理员先用 `POST /site/admin/model-pricing/import/preview` 携带 `source_version` 和可选 `model_ids` 预览，再显式选择 `new` 或 `update` 调用 `POST /site/admin/model-pricing/import/apply`。应用前会重新抓取并校验源版本、共享模型版本；冲突只跳过，不覆盖新修改。导入只更新所选 `CatalogModel` 的基准价和来源元数据，不创建或启用供应商映射，不修改供应商倍率、别名或历史账单。

单次应用最多 500 个模型；更大的选择应由管理界面分批提交。每批都是独立事务：若源或参考套餐在后续批次变化，服务端返回 409，之前已成功提交的批次不会回滚；调用方必须向管理员展示实际已提交批次数量，不能把分批过程伪报为全量原子回滚。

价格换算固定 USD=CNY 1:1，无汇率、利润或手续费。每元积分沿用充值套餐目录中 `reference_package` 的最大 `credits_per_yuan`。原始价格是每百万 Token：后端统一先尝试每 1000 Token 的积分值；若四位小数无法精确表示，再使用每 1,000,000 Token 的单位；两者都无法在既有四位小数/上限内精确表示时返回 `precision_overflow`。预览和应用共用同一换算函数，`after` 直接返回管理页使用的 `policies`，前端不重复计算。

不可同步项会保留原模型并标记原因：`missing_cost`、`missing_capability_price`、`tiered_cost`、`unsupported_unit`、`invalid_price`、`precision_overflow`、`alias_conflict`、`version_conflict` 或 `source_unavailable`。手动定价不会自动覆盖；只有管理员在预览后明确选择的模型才会应用。
