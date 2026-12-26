# 统一模型与计费契约（Issue #175）

本契约供模型路由、供应商、图片、检索和管理界面共用。金额使用积分，不使用浮点；所有 Decimal 在 HTTP JSON 中序列化为十进制字符串。版本字段为整数 `version`。未确认的旧售价冲突必须显式预览并确认，不得静默改价。

## 标准模型身份与能力

`CatalogModel.id` 是唯一标准模型身份。同一模型可以同时声明以下能力，能力字符串固定为：`chat`、`image_generation`、`image_edit`、`embedding`、`rerank`。供应商别名不是模型身份：`SiteModelProvider.model` 是上游模型标识，`name` 是显示名，`model_id` 外键指向标准模型；`CatalogModel.source_key` 仅供外部目录同步去重。

`CatalogModel.capabilities` 为能力字符串数组；`prices` 是用户基准价，`cost_prices` 是可选的独立基础成本，按能力或 Chat 子项回退到基准价，不要求重复录价。`sales_multiplier` 默认 `"1"`，只影响售价。`ModelConnection.default_multiplier` 和 `SiteModelProvider.multiplier_override` 只影响成本，override 为 null 时继承连接默认值。用户价 = 基准价 × 销售倍率 × 原账户倍率。用户端不含供应商成本倍率。供应商映射 `capabilities` 为 null/空时继承标准模型能力，非空只能收窄；`priority` 默认 100，数值越大优先，同优先级按估算成本升序、ID 稳定排序。

每个计价结构含 `{unit, unit_size, credits_per_unit, enabled}`。Chat 在 API 为 `prices.chat.{input_tokens,cached_input_tokens,output_tokens}`，持久层沿用三个 `llm_*_tokens` 键。Embedding 默认 `tokens`（单位量 1000），Rerank 默认 `requests`（单位量 1）；两者都支持 `tokens`、`requests` 和显式 `free`。图片生成和编辑可独立配置按张 `images` 或按规格 `spec`；规格项 `{key,label,unit_size,credits_per_unit}`，key 为 `size:quality`，操作已由能力区分。按规格模式仍以成功张数结算。

## 冻结报价、计量与结算

在任何可计费操作开始前冻结报价，完成后按成功实际单位结算；修改标准价、倍率或映射不会改变历史报价/账单。`BillingSnapshot.context` 保存 admission 销售价、单位、账户倍率、model ID/version 和费率版本；实际使用的 mapping/connection 成本版本另外在成本快照中记录，避免 failover 导致用户售价改变。旧快照与既有账本格式不改写。免费调用仍可记录零额 `UsageEvent`。

共享 helper：

- `app.billing.catalog_prices.resolve_model_quote(db, account_id, model_id, capability, *, context=None, spec_key=None, mapping_id=None)` 返回仅内部使用的售价报价；标准价已应用销售倍率，映射旧售价不再乘销售倍率。`account_multiplier_percent` 另有记录，结算时应用。公开 API 使用专用序列化，不返回内部倍率与来源。
- `resolve_mapping_cost(db, mapping_id, capability, *, spec_key=None)` 返回实际映射成本、单位与 mapping/connection 版本，仅内部使用。调用可在标准价不变时更换实际成本来源。
- `operation_snapshot(db, account_id, request_id, event_key, *, capabilities=(), provider_id=None, context=None, model_id=None, mapping_id=None, spec_key=None)` 持久化 `BillingSnapshot`，`row.context["prices"]` 按计价键索引。`provider_id` 专用于旧账务绑定 `LLMProviderConfig.id`；图片和检索使用 `model_id`、`mapping_id`。Chat 首次冻结售价，尝试时另冻结各供应商成本。相同账号、请求和 event key 返回原快照。
- `settle_catalog_usage(db, account_id, actor_user_id, request_id, capability, units, snapshot, idempotency_key, metadata=None, *, hold=None)` 结算已确认用量。幂等重试不重复扣款；余额不足时记明确的待扣款并保留成功结果。托管检索每次成功调用分别计量；多向量空间可能产生多笔。Token 模式没有实测用量则记录 `usage_missing` 并返回预授权，不猜用量、不扣费；历史检索不走此路径。图片只按成功张数收费。

管理端错误沿用 FastAPI `detail`：未授权/不支持为 403/422，缺资源 404，版本冲突 409，服务/价格不可用 503，积分不足沿用现有 CreditError 路径。

## 管理 API

所有管理路径要求站点管理员。更新和删除按各接口要求传 `version`；陈旧版本返回 409，缺失必填字段通常返回 422。标准模型与用量列表分页返回 `{items,total,limit,offset}`（默认 limit 50，最大 200）；供应商连接与映射列表返回数组。金额和倍率用十进制字符串。

- `GET/POST /site/admin/unified-models`：按 `q`、`capability` 筛选或创建标准模型。写入字段 `{name,capabilities,prices?,cost_prices?,sales_multiplier?}`；`source_key` 与 `source_metadata` 由目录导入管理。
- `GET /site/admin/unified-models/{id}`：返回同字段及 `id,version`。
- `PUT /site/admin/unified-models/{id}`：输入 `{version,name,capabilities,cost_prices?}`；已有模型的售价由下列入口更新。
- `POST /site/admin/unified-models/{id}/price-preview`：输入 `{version,prices,sales_multiplier}`，返回 `{items:[{capability,old_price,new_price,affected_mappings}],legacy_conflicts:[{mapping_id,legacy_price,proposed_price,kind}],requires_confirmation,preview_token}`，不写数据。费率为账户折扣前的有效价。
- `POST /site/admin/unified-models/{id}/price-apply`：输入 `{version,prices,sales_multiplier,confirm_price_conflicts,preview_token?}`。有历史异价必须传 `true` 与当前预览 token；版本、映射、关联连接或方案变化使该 token 失效。事务校验仍启用映射的计价完整性，只有成功后才移除旧售价覆盖。
- `GET /site/admin/unified-models/{id}/usage`：分页查询模型实测账单、成本、毛利和结算状态。无法匹配计量单位或无已知成本的旧记录不推算毛利。普通用户无权读取供应商成本。
- `GET/POST /site/admin/model-connections`、`GET/PUT/DELETE /site/admin/model-connections/{id}`：供应商配置 CRUD；写字段包含 `name,platform,api_protocol,base_url,api_key?,default_multiplier,enabled`，密钥读回永不返回。
- `POST /site/admin/model-connections/{id}/test`：传 `{version}` 检查模型列表，返回 `{ok,latency_ms,protocol,capabilities,error_code,error_message,model_count?}`；不做推理，`capabilities` 不用于判定能力。
- `GET/POST /site/admin/model-mappings`、`GET/PUT/DELETE /site/admin/model-mappings/{id}`：映射 CRUD；创建或更新包含 `connection_id`、`connection_version` 和映射设置，不写用户售价。`multiplier_override` 为成本倍率，`null` 清除覆盖，`"0"` 为零成本。
- `POST /site/admin/model-connections/{id}/models/sync/preview`：传 `{version}`，返回候选、缺失映射和 `preview_token`。同连接原映射保留；跨连接同名只作候选，歧义须人工选择。
- `POST /site/admin/model-connections/{id}/models/sync/apply` 或 `POST /site/admin/model-mappings/batch-match`：传 `{version,preview_token,selections}`；后者还需 `connection_id`。返回 `{created,updated,ignored,conflicts}`。缺失映射只能忽略或显式停用；不会自动删除，也不会覆盖未提交的成本倍率或能力。
- `POST /site/admin/model-mappings/{id}/test`：传 `{version,connection_version,capability,request_id,confirm_paid:true}`；按请求 ID 去重并审计，不把连通性检查当作能力验证。

连接和映射的 `DELETE` 是归档，成功返回 204；已经归档的 ID 在普通管理入口返回 404。连接下仍有未移除映射（包括停用映射）时不能删除连接。停用不是归档。具体步骤见[停用、移除与重建](model-connections.md#停用移除与重建)。

## 移除预览与确认

- 管理员以 `{version}` 调用 `POST /site/admin/model-mappings/{id}/removal-preview`（兼容 `/site/admin/llm-providers/{id}/removal-preview`）。预览只读，返回 `{version,preview_token,impacts,blockers,affected_accounts}`；影响项为 `{code,count}`，`affected_accounts` 按账户去重。阻断项还可能带操作者所属的 `library_ids`，其他账户只计数。真实在途调用或依赖该映射的现用向量索引属于阻断，不是可以确认后自动解除的配置；有阻断时 `preview_token` 为 `null`。
- `DELETE /site/admin/model-mappings/{id}`（或兼容前缀）传 `{version,preview_token?}`。有影响时须带当前管理员取得的有效令牌确认。版本或预览后的状态变化、缺少有效确认、存在阻断返回 409；重新获取预览，不重用旧令牌。非管理员返回 403；非法请求结构返回 422；不存在或已归档的映射返回 404。成功返回 204，无响应体。删除连接仍使用 `{version}`，不走映射预览。
- 确认后，在同一事务中解除直接指向该映射的站点或旧图片默认设置、账户策略和旧版活跃绑定，再归档映射。不会自动选择一个替代标准模型，也不会把已有的空账户授权策略变成全开放。旧绑定行及其 ID 和历史引用、旧售价记录、历史快照和账本都保留。成功审计 `models.deleted` 的 `details` 只记录 `{count,fields}`：`count` 是受影响账户数，`fields` 是影响类型到数量的映射；不记录受影响账户 ID、确认令牌或凭据。

## 既有售价迁移

Alembic `0089_unified_model_contract` 不合并目录模型 ID。Chat 按各映射原有有效倍率计算旧售价；同价则保留等价标准售价，异价则留在映射 `legacy_prices`。图片按操作与规格搬运原有效售价，只有相同的价目且标准模型倍率为 1 时直接提升为标准价；其余保留映射有效价，不能乘第二次倍率。原独立图片成本保留于 `legacy_cost_prices`，不因确认售价而删除。旧图片默认 ID 从 mapping 转为标准模型 ID，原 mapping 仍记录为异价期间的默认路线；旧图片任务及所有历史账单、快照不改写。从原 Chat 绑定可明确关联的历史消息补标准模型 ID。

管理员可以在同一个模型的价格预览里查看所有遗留操作、规格和原映射价，再一次确认整份精确方案。旧定价编辑、models.dev 更新、映射改接均不能绕开对应冲突保护。移除带有待确认旧价的映射须通过移除预览确认影响；这不是确认统一售价，也不会删除旧价记录。回滚前先停止写入并备份；有已生效的新向量、报价、协议或无法还原的默认线路时，迁移拒绝降级，须从备份恢复，不会丢弃数据后继续启动。

## 供应商归档迁移与回退

`0091_supplier_archive` 接在 `0090_search_model_defaults` 之后。它为 `ModelConnection`、`SiteModelProvider` 增加可空的 `deleted_at`；存量值为 `NULL`，不改启停状态、主键和历史外键。原来的连接内上游别名和映射键唯一性只约束未归档的记录。同键重建产生新 ID，不重写历史账本、快照或结果引用。

普通业务查询隐藏归档记录。只有读取历史且确有需要时，才可显式使用 `include_deleted=True` 查询归档行；历史查询不得用来路由、执行或恢复旧凭据。删除连接时会清除保存的连接地址和凭据；移除映射时会清除旧终态图片任务中的上游凭据副本，历史结果和快照引用仍保留。

回退前停止写入。仅当两张表都不存在归档记录、并已核对应用版本和数据库状态时，才可用 `alembic downgrade 0090_search_model_defaults` 回退这一步。任一表已有归档记录时，`0091` 会拒绝降级，即使没有重建同名映射。不要清空归档标记、硬删历史，或直接启动旧代码绕过保护。确需回退时，从升级前的备份恢复并使用匹配的旧版 API/Worker；恢复不会自动保留备份点后的配置、任务或账务数据，须先核对这些变更。

## 用户 API

- 登录后 `GET /models` 返回 `{default_model_id,models,items}`；`GET /models/available` 另外返回兼容字段 `providers`（Chat 子集）和 `default_provider_id`，ID 仍是标准模型 ID。模型和能力须在账户权限范围内且有可用线路与价格。公开价为用户销售价，不含供应商连接、上游别名、成本价、倍率或内部优先级。
- `POST /conversations/{conversation_id}/messages` 和 `POST /knowledge-bases/{knowledge_base_id}/answer` 提交标准 `model_id`；`POST /image-tasks` 可选 `model_id`，省略时使用生成或编辑的站点默认值。默认图片设置通过 `GET/PUT /site/admin/image-models` 管理，使用标准模型 ID。
- 供应商切换或 failover 不改变 admission 销售价。用户侧返回/错误不得暴露成本和供应商密钥。

## 向量空间与重建

站点管理员通过 `GET/PUT /site/admin/unified-models/search-defaults` 读取或保存 `{embedding_model_id,rerank_model_id,version}`，两个 ID 都是标准模型 UUID 或 `null`，PUT 必须提供两项。新选择必须声明对应能力、具备可用线路和售价；版本过期返回 409。迁移 `0090_search_model_defaults` 不推断默认模型，初始两项皆为 `null`；存在选择时拒绝降级，管理员可先显式解除选择。

迁移 `0097_knowledge_modes` 将既有库和文档标为 `smart`，不重建、删除向量或追溯计费。新建库默认 `economy`，也可显式指定 `smart`。`KnowledgeBase.search_mode` 只决定新文档默认值，检索按授权范围内的 `Document.search_mode` 执行。经济切片状态为 `SKIPPED`，文档解析后即 `READY`。备份后迁移；已有经济文档时回退须恢复备份，不能让旧 Worker 自动补建索引。

`POST /knowledge-bases/{id}/upgrade` 先传 `{"scope":"documents","document_ids":["文档 UUID"]}` 或 `{"scope":"library"}` 取得费用预估。用户确认后带原参数及返回的 `confirmation` 再提交。范围、版本或报价变化时重新预估；余额不足返回 402。任务复用原件和切片，按已有空间与批次检查点恢复；仅成功后切换文档模式。`reindex` 仅用于智能文档，不能替代升级确认。

智能文档未选择 Embedding 时，新入库沿用环境配置；未选择 Rerank 时不重排。已选模型不可用时不自动切换到其他标准模型、价格或环境线路；重排无法完成时保留原 RRF 顺序。修改默认值不改写既有文档的向量空间，按已有索引做查询；重建可显式迁移至新的空间。

旧 `Chunk.embedding` 1024 维列保留为 legacy 专用路径，历史向量没有身份时不推断/回填管理模型身份、不与新模型向量混查。新模型使用 nullable `Chunk.catalog_embedding`，其身份记录于 `Document.embedding_space_key` 与 `Document.embedding_space`。`Document.pending_embedding_space`、`Chunk.pending_embedding` 和 `IngestionJob.embedding_target` 暂存显式重建目标；`embedding_rebuild` 标明显式 reindex。重建期间 READY 旧索引仍可检索；同一 revision 的新批次全部成功后，以事务切换 pending→active；失败、取消保留旧 active 空间并可重试。空间 revision/dimension 独立于 CatalogModel 价格 version，价格修改不会重建索引。`QueryTrace.search_models` 记录实际 embedding/rerank 身份与版本。
