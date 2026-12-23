# 架构治理：先观察增量

适用于开发与 PR 评审。模块归属沿用 [后端架构](../backend-architecture.md) 和 [开发约定](../../AGENTS.md)，不依赖个人安装的 Skill。第一期只读观测，不接入 CI、不改变发布流程。

## 在仓库根目录运行

使用 Git、Python 3.11、Node 22+。工具独立锁定 TypeScript 5.9.3 的编译器 API，避免改变前端依赖；不等于用应用编译器做完整类型检查。

```sh
npm ci --prefix scripts/architecture --ignore-scripts --include=dev
python -B scripts/architecture/check.py
python -B -m unittest discover -s scripts/architecture -v
```

首行仅在初次使用或锁文件变化时运行。检查读取工作区（含尚未提交且未被忽略的文件）；比较分支时在同一个工作目录切换并保持无关源码变更隔离。语法、依赖安装或基线读取失败会非零退出，不能按零增量处理。发现差异只报告，不阻断。

## 如何看报告

首版 [快照](../../scripts/architecture/baseline.json) 来源：`v0.1.56` / `f0ae861a4a1b45a3c164ac82294e57f3c05fd485`，282 个 TS/TSX、195 个 Python 文件。每行 `[规则, 来源文件, 目标模块, 导入符号, 形式, 行号]`。前五项和次数标识依赖，行号只帮助定位。替换目标会同时报告移除和新增；同规则、同文件到同目标新增符号、重复引用或类型转值标为“加深或变更”，并不自动断言变坏。删除项的行号对应旧快照。重命名也应两侧核对。

| 规则 | 观察的方向及例子 | 首版记录 |
|---|---|---:|
| FE-001 | features → app；页面装配业务允许，业务反向取页面实现需复核 | 230（其中显式类型 30） |
| FE-002 | lib → app；如统一模型工具反向引用请求客户端 | 9（显式类型 6） |
| FE-003 | components/ui → features 或 app；业务可组合公共控件，反之不应依赖具体业务 | 0 |
| FE-004 | 同步值导入形成的环内边；当前为认证与上传互引，类型和延迟加载不构成此类环 | 2 |
| BE-001 | 后端域外导入 admin，排除 main 装配和 admin 内部引用 | 0 |
| BE-002 | 跨域直接导入下划线开头的内部符号或子模块；域内使用不计 | 12 |
| BE-003 | app 根目录新增 Python 文件超出已知入口、ORM 和初始化清单 | 0 |
| BE-004 | billing 与 model_catalog 双向导入，私有项优先归 BE-002；合法报价调用也需要辨明契约，不是禁止双方合作 | 50 |
| UNRESOLVED | 未定位的相对路径、`@/`、非常量动态引用或 Python app 模块；单独排查，不是放行项 | 0 |

303 条是规则命中的符号记录，不是 303 个缺陷。FE-001 涉及 63 个来源文件。同一语句有多个符号时分开计，不能与早期按语句的粗查直接相减。

## 契约与人工验收

| 变化场景 | 归属、入口与禁止事项 | 需要证明的行为 |
|---|---|---|
| 登录后上传、切换用户 | [认证装配](../../frontend/features/auth/auth.tsx) 按用户 ID 挂载上传 Provider；[上传](../../frontend/features/knowledge/uploads/document-uploads.tsx) 从[会话契约](../../frontend/features/auth/session.tsx)读取身份，拥有任务、分片、轮询和本地进度，不能由本地记录授予文件权限 | 切页保持任务；换账号不展示前一账号任务；断网后查询真实状态，不重复创建 |
| 模型与管理界面 | 页面组合业务控件，[请求客户端](../../frontend/lib/http/api.ts) 统一传输，后台共享控件与变更守卫归 features/admin，模型类型归 features/models | 区分鉴权失败、限流和暂时失败；模型配置保存后重新读取，不自行推导账务结果 |
| 知识库入库与检索 | 授权后由 knowledge 管理上传、文档版本及任务状态；[完成上传](../../backend/app/knowledge/ingestion/uploads.py) 提交后投递，Worker 经既有任务名执行，维护任务恢复待处理记录。前端不决定最终入库状态 | 复核 [上传恢复测试](../../backend/tests/test_cos_uploads.py)；断投、重投、崩溃后不重复入库；越权或删除后不可检索，引用可回原版本，无证据拒答 |
| 模型调用与结算 | model_catalog 拥有能力、线路和配置版本，model_runtime 执行调用，billing 拥有计价快照、预留和账本。新图像路径通过 `settle_catalog_usage` 结算；[旧图片任务](../../backend/app/images/tasks.py) 的冻结报价不能随迁移重算。`_entry` 仅 flush，不替用例提交 | 人工追踪调用者提交与回滚；同一任务重复执行、失败回滚、报价更新后恢复均不得二次扣费或丢失预留 |
| 支付回调、后台变更 | payments 决定订单状态，billing 记账；admin/router 仅装配，不替代域内授权与事务。账本、订单不能由页面或后台装配直接写入 | 复核重复回调、并发与部分失败时订单和积分一致，区分站点与工作区权限 |

## 从功能定位代码

前端 `app` 按 URL 查路由，`features` 按功能查实现。后台页面也是入口，业务面板与普通用户功能按领域放在一起；只有跨领域的管理壳和共用装配放在 `features/admin`。后端按业务所有权定位，不要求与前端目录机械同名。

| 任务 | 前端 features 下 | 后端 app 下 |
|---|---|---|
| 上传恢复、知识库检索 | `knowledge/uploads`、`knowledge/retrieval` | `knowledge/ingestion`、`knowledge/retrieval.py`；联网搜索另看 `search` |
| 对话和工具 | `chat`、`extensions` | `conversations` 管消息，`agent` 执行工具，`skills` 与 `integrations` 管扩展 |
| 模型供应商与调用 | `models/providers`、`models/catalog` | `model_catalog` 管配置与路由，`model_runtime` 执行协议 |
| 定价、用量与充值 | `billing/pricing`、`billing/usage`、`payments` | `billing` 管积分与结算，`payments` 管订单 |
| 文件、存储与云电脑 | `resources/storage`、`resources`、`cloud-computer` | `files` 管权限与对象，`infra` 适配存储，`cloud_computer` 管实例 |

## 后端跨域调用约定（第三期）

- 计费读取配置走 `providers.connection_ready`（批内按连接缓存布尔值）；设置默认检索模型走 `shared_providers.has_search_route`（按能力、价格和凭据筛选）。两者保留各自既有判断，不把密钥交给计费模块。这两条替代导入仍按 BE-004 报告，未设置例外。
- 云电脑、套餐购买和旧图片任务分别调用 [charge_cloud_interval、charge_storage_package、settle_legacy_images](../../backend/app/billing/credits.py)。计费持有扣款符号、流水键和事件格式；调用者仍负责锁、状态推进和事务提交。旧图片零产出释放预留，保留零用量事件，见[回归测试](../../backend/tests/test_legacy_image_boundary.py)。
- 调用者先完成授权；插件、技能通过 [current_storage_key 和 bind_mounted_key](../../backend/app/files/workspace.py) 读当前键或更新挂载指针。图片交付通过 `stage_generated_file` 暂存，仍由任务在失败时回滚并清理已上传对象。

## 评审与基线维护

1. 先运行检查。在 PR 中列出新增、加深、移除、未解析项和相关行为证据。对已有记录也检查调用时机、事务和写权限；零增量只代表依赖身份未变化。
2. 新增边优先复用域内入口。确需例外时记录精确来源、目标、符号、理由、风险、负责人、退出条件与到期日，需维护者明确批准。不得据此豁免权限、幂等或计费行为；当前没有自动豁免逻辑。
3. `python -B scripts/architecture/check.py --snapshot` 只向标准输出打印候选 JSON。禁止直接重定向到正式基线；消减存量后逐条复核移除项，经独立评审收紧，否则重新引入旧边可能难以发现。新增边不得随普通功能合入基线。工具口径变化须在同一源码上对比两版，解释差异后再批准更新。

## 范围与盲区

前端限 `frontend/{app,features,components,lib}`，扫描 import、再导出、动态 import、require 和类型导入；值边按语法推断，未做打包消除或运行时验证。外部包、样式等资源、未解析的非 `@/` 裸别名及间接调用不保证覆盖。后端限 `backend/app`，按 AST 识别 import/from，包含函数内和条件导入，不验证符号实际存在、不追踪重导出后的私有访问和动态装配。反向引用、运行调用、数据库写权限是不同问题。任务队列、事件、表写入、实际授权和故障恢复仍要单独检查。撤销本期工具与文档不需要回滚应用或数据库。
