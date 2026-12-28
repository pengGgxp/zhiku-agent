# 管理后台：标准模型就绪与价格试算

任务 `task-92`，场景与非目标见 [管理后台本地重构](tasks/admin-center.md)。下列扩展均在既有 `/site/admin/unified-models` 下，沿用站点管理员鉴权；不增加普通用户接口，不返回 URL、加密串、明文密钥或可直接调用的配置，不探测供应商，也不改变实际调用、授权、结算或历史账单。

## 列表和详情

- `GET /site/admin/unified-models`：保留 `q`、`capability`、`limit`（默认 50，最大 200）、`offset` 和 `{items,total,limit,offset}`；新增可选 `readiness=ready|partial|blocked|attention`。`attention` 匹配 `partial` 和 `blocked`；筛选在分页前进行，排序仍为名称、ID。`capability` 过滤模型声明的能力，`readiness` 过滤整个模型的状态。
- 列表可传 `order=asc|desc` 指定名称方向（默认升序，同名按 ID 升序）。`include_attention=true` 时复用批量就绪判定，附加 `attention_total`，统计搜索和能力条件内、应用状态过滤和分页前的需关注数量。
- `GET /site/admin/unified-models/{id}`：保留既有标准模型字段。列表和详情都新增 `readiness`；详情另新增 `lines` 和 `pricing_comparison`。保存接口回执仍为既有模型字段，界面应用成功后重新 GET 详情同步状态。

```json
{
  "readiness": {
    "status": "partial",
    "line_count": 2,
    "ready_line_count": 1,
    "capabilities": [
      {"capability":"chat","status":"ready","reason":null,"ready_line_count":1},
      {"capability":"embedding","status":"blocked","reason":"pricing_unconfigured","ready_line_count":0}
    ]
  },
  "lines": [
    {"mapping_id":"…","connection_id":"…","connection_name":"…","name":"…","upstream_model":"…","priority":100,
     "enabled":true,"connection_enabled":true,"published":true,"capabilities":[
       {"capability":"chat","status":"ready","reason":null}
     ]}
  ]
}
```

- `ready`：所有声明的能力均有配置合格且售价有效的可用线路；`partial`：仅部分能力满足；`blocked`：无能力满足，亦包含没有声明能力的迁移模型。`ready_line_count` 按线路去重统计，只要有一个站点就绪能力即可计入。归档线路/供应商不参与当前读。线路按优先级降序、ID 排序，只是展示顺序，不承诺实际路由、回退、实时健康、默认模型或特定账户授权。
- 向量化与重排由站点调用，不要求线路公开。默认模型页从管理目录按能力读取候选，保存时复核对应能力的就绪状态。未设置向量模型时不能新建向量索引，未设置重排模型时不重排。其他能力仍要求发布；设置检索默认值不会发布线路或改变用户授权。
- `reason` 是可执行原因码：`no_line`（无现役关联）、`capability_unconfigured`（未声明/缺能力协议或必要配置）、`line_disabled`、`connection_disabled`、`service_not_ready`（缺/无法解密凭据、无有效地址/上游模型）、`not_published`、`pricing_unconfigured`（含未报价的图片默认规格）。有就绪线路则能力原因是 `null`；否则优先选择最接近就绪的已关联线路的原因。`lines[].capabilities` 为线路与模型共同声明的能力（未指定线路能力时沿袭旧行为）；状态针对每项能力，不能保证其他规格可调用。
- 概览复用 `app.billing.model_readiness.load_model_readiness(db, models)` 返回的 `{UUID: readiness}`，不加载试算明细。

## 价格与成本试算

详情的 `pricing_comparison` 和 `POST /{id}/price-preview` 返回的同名数组共用下方结构。详情显示当前标准售价，预览显示草稿的拟售；其中线路成本始终来自当前已保存配置。在草稿应用后，依赖售价基准的成本可能变化；这样的行另附同单位的 `after_cost`、`after_gross_margin_credits`（仅用于试算，不是回执）。

```json
{
  "pricing_comparison": [
    {"capability":"chat","dimension":"input_tokens","spec_key":null,"spec_label":null,
     "sale":{"unit":"tokens","unit_size":1000,"credits_per_unit":"1.5"},
     "lines":[
       {"mapping_id":"…","connection_id":"…","connection_name":"…","name":"…","status":"ready","reason":null,
        "current_sale":{"unit":"tokens","unit_size":1000,"credits_per_unit":"1.2"},"current_sale_source":"legacy_mapping_sale",
        "cost":{"unit":"tokens","unit_size":10000,"credits_per_unit":"5"},"cost_source":"catalog_cost",
        "cost_multiplier":"1","cost_multiplier_source":"connection_default","comparison_status":"comparable",
        "cost_for_sale_unit":"0.5","gross_margin_credits":"1","cost_changes_on_apply":false,
        "after_cost":null,"after_gross_margin_credits":null}
     ]}
  ]
}
```

- `capability` 为标准能力；Chat `dimension` 为 `input_tokens|cached_input_tokens|output_tokens`，其他为 `null`。图片按张用 `spec_key:null`；存在规格价时按对应规格独立对比，不在规格之间换算、取平均或虚构总体毛利。线路不支持对应规格时不参与该规格比较。缺价的能力也返回行（`sale:null`）；无关联线路时 `lines:[]`。试算展示已关联线路（包括未放行、停用者；看 `status` 和 `reason`，不把成本存在等同于可调用）。
- 标准 `sale` = 标准销售基准 × 标准销售倍率，未乘账户倍率。每条线路 `current_sale` 用当前同维度旧映射价（已生效，**不**再乘销售倍率），否则用当前标准销售价；`current_sale_source` 为 `legacy_mapping_sale|catalog_model|null`。`gross_margin_credits` 对比标准 `sale` 与该线路成本，不是历史毛利或该线路旧售价的实际毛利。
- `cost_source` 为 `legacy_mapping_cost|catalog_cost|catalog_sale_base|null`，按此顺序逐项选取；有独立配置但停用或缺该规格时不静默跨来源补价。旧独立线路成本已生效、倍率固定为 `1`；否则覆盖（包含 `0`）替代连接默认，`cost_multiplier_source` 为 `legacy_mapping_cost|mapping_override|connection_default|null`。`cost` 保留来源单位量；每个金额用十进制字符串（`"0"` 是显式零、`null` 是没有相应数据），不以 JSON 浮点表达。
- `comparison_status` 为 `comparable|sale_missing|cost_missing|unit_mismatch|spec_unsupported`。同计量单位（图片 `images` 与同规格 `spec` 可比较、成本按 `free` 明确为零）才按 `sale.unit_size` 换算 `cost_for_sale_unit`；`gross_margin_credits` 用同一单位量的拟售减换算成本。换算和毛利按现有积分精度；不可比较时这两项为 `null`。`cost_changes_on_apply` 标识草稿是否改变售价基准回退成本；仅在为 `true` 时解释 `after_cost`（`null` 表示应为缺价），`after_gross_margin_credits` 为应用后用当前相同单位量试算的毛利。原有独立成本不会受售价草稿影响。

## 预览与确认

- `POST /site/admin/unified-models/{id}/price-preview` 仍接受 `{version, prices, sales_multiplier}`；保留既有 `{items, legacy_conflicts, requires_confirmation, preview_token}`，另有 `pricing_comparison`。`items` 是未乘账户倍率的变更前后价与影响线路 ID；冲突需逐条展示。试算不写入。
- `POST /site/admin/unified-models/{id}/price-apply` 发送原草稿与返回的 `preview_token`；存在旧价冲突时另显式传 `confirm_price_conflicts:true`。**只要传入字符串（含空字符串）就校验**，即便没有旧价冲突；省略或 `null` 且无旧价冲突兼容旧调用。令牌不透明，草稿、标准模型版本、关联线路身份或映射/连接版本变化后以 `409` 拒绝，保留草稿，重新读模型/预览后再确认。启用线路失去原有报价仍由既有规则拒绝，不能以确认绕过。
- 独立成本沿用 `PUT /site/admin/unified-models/{id}` 与模型版本，例如 `{version,name,capabilities,cost_prices}`。它与售价应用是两个写入；分步反馈、每一步带最新版本。成本保存会使此前售价预览失效。应用/保存错误不当作成功；成功后重新 GET，再显示服务端事实。

验收用本机隔离数据库和站点管理员/普通用户访问，覆盖五能力、单位量及图片规格、旧价冲突、独立成本回退及零值、多供应商、无可用凭据、筛选分页与失效的令牌；不接实际库或收费上游。
