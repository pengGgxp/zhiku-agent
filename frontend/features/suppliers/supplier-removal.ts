// 供应商上游模型移除预览（#183）：把后端的移除影响与阻断翻译成管理员能执行的说明。
//
// 契约（与 backend/app/model_catalog 一致，supplier-sol / search-sol 已确认）：
// - POST /site/admin/model-mappings/{id}/removal-preview {version}
//   -> {version, preview_token, impacts:[{code,count}], blockers:[{code,count,library_ids?}], affected_accounts}
// - DELETE /site/admin/model-mappings/{id} {version, preview_token?}
// - 只列出计数为正的项；无影响也无阻断时 DELETE 可不带令牌。
// - 版本变更、令牌失效、有影响未确认、仍有真实阻断，后端一律 409 并给 detail。
// - 令牌绑定当前映射与其全部影响身份/版本，不可跨映射使用；移除成功后旧 ID 变 404。
//
// 本模块只做纯逻辑：文案映射、可执行性判定与请求代号守卫，不发请求，
// 因此可以被 node --test 直接加载。

/** 可解除影响类型；后端只在计数为正时返回对应项。 */
export type RemovalImpactCode =
  | "site_default"
  | "image_generate_default"
  | "image_edit_default"
  | "account_default"
  | "account_allowlist"
  | "workspace_binding"
  | "legacy_prices";

/** 真实阻断类型；存在任一项就不能移除，必须先由管理员处理。 */
export type RemovalBlockerCode =
  | "active_embedding_index"
  | "ingestion_job"
  | "chat_execution"
  | "image_task"
  | "thinking_test"
  | "paid_probe"
  | "title_task"
  | "billing_snapshot"
  | "unresolved_dependency";

/** 后端返回的计数项。 */
export type RemovalCount = { code: string; count: number; library_ids?: string[] };

/** 移除预览结果。 */
export type RemovalPreview = {
  version: number;
  /** 存在真实阻断时后端返回 null：没有可确认的移除，必须处理完再重新预览。 */
  preview_token: string | null;
  impacts: RemovalCount[];
  blockers: RemovalCount[];
  affected_accounts: number;
};

/**
 * 可解除影响的名称。
 *
 * Args:
 *   code: 后端影响代码。
 */
export function impactLabel(code: string): string {
  return {
    site_default: "站点默认线路",
    image_generate_default: "默认图片生成模型",
    image_edit_default: "默认图片编辑模型",
    account_default: "账户默认模型",
    account_allowlist: "账户可用授权",
    workspace_binding: "工作区显式绑定",
    legacy_prices: "待确认的历史售价",
  }[code] ?? "其它配置";
}

/**
 * 该影响实际会变成什么。
 *
 * 逐条对齐 backend/app/model_catalog/removal.py 的 clear() 与
 * routing.py 的默认线路解析，不做超出实现的承诺：
 * - 默认指向只被清空，后端不会自动挑选替代线路；
 * - 账户有独立策略时默认值不会回落到站点默认，因此不能说“由站点默认接管”；
 * - 账户授权只摘掉这一条线路，同标准模型的其它线路仍然可用。
 *
 * Args:
 *   code: 后端影响代码。
 */
export function impactEffect(code: string): string {
  return {
    site_default: "站点默认线路会被清空，需要你重新指定",
    image_generate_default: "默认图片生成模型会被清空，需要你重新指定",
    image_edit_default: "默认图片编辑模型会被清空，需要你重新指定",
    account_default: "这些账户的默认模型会被清空，不会自动改用其它线路",
    account_allowlist: "只摘掉这条线路的授权；同标准模型的其它线路仍可选用",
    workspace_binding: "这些工作区的固定绑定会被停用",
    legacy_prices: "历史售价原样保留，价格不会被改动",
  }[code] ?? "相关配置会被一并处理";
}

/**
 * 阻断原因的名称。
 *
 * Args:
 *   code: 后端阻断代码。
 */
export function blockerLabel(code: string): string {
  return {
    active_embedding_index: "生效中的向量索引",
    ingestion_job: "排队或处理中的摄取任务",
    chat_execution: "正在进行的对话",
    image_task: "正在进行的图片生成",
    thinking_test: "正在进行的思考测试",
    paid_probe: "正在进行的付费能力探测",
    title_task: "正在生成的会话标题",
    billing_snapshot: "尚未结束的结算",
    unresolved_dependency: "状态待核实的引用",
  }[code] ?? "其它在用依赖";
}

/**
 * 解除该阻断需要做的动作；阻断项一律给出可执行的下一步，不提供绕过入口。
 *
 * Args:
 *   code: 后端阻断代码。
 */
export function blockerAction(code: string): string {
  return {
    active_embedding_index: "换用其它线路重建向量索引后再移除",
    ingestion_job: "等待任务结束，或先取消这些任务",
    chat_execution: "等待这些对话结束",
    image_task: "等待这些图片生成结束",
    thinking_test: "等待这些思考测试结束",
    paid_probe: "等待这次探测结束",
    title_task: "等待标题生成结束",
    billing_snapshot: "等待结算完成后再移除",
    unresolved_dependency: "先核实这些记录的当前状态，再重新预览",
  }[code] ?? "先处理这些在用依赖";
}

/** 移除前的可执行性判定。 */
export type RemovalReadiness = {
  /** 存在真实阻断，不能移除。 */
  blocked: boolean;
  /** 有配置会被解除，需要管理员显式确认。 */
  needsConfirm: boolean;
  /** 会被解除的配置条目数（按影响类型计）。 */
  impactKinds: number;
  /** 会被解除的配置总数。 */
  impactTotal: number;
  /** 受影响的账户数。 */
  accounts: number;
  /** 被阻断的依赖总数。 */
  blockerTotal: number;
};

/**
 * 汇总预览结果，决定移除按钮是否可用、是否需要显式确认。
 *
 * Args:
 *   preview: 后端移除预览。
 */
export function removalReadiness(preview: RemovalPreview): RemovalReadiness {
  const impactTotal = preview.impacts.reduce((sum, item) => sum + Math.max(0, item.count), 0);
  const blockerTotal = preview.blockers.reduce((sum, item) => sum + Math.max(0, item.count), 0);
  return {
    blocked: preview.blockers.length > 0,
    needsConfirm: preview.blockers.length === 0 && impactTotal > 0,
    impactKinds: preview.impacts.length,
    impactTotal,
    accounts: Math.max(0, preview.affected_accounts),
    blockerTotal,
  };
}

/**
 * 判断一次响应是否仍属于当前请求。
 *
 * 预览与删除之间存在竞态：管理员可能在响应回来前已经关闭弹窗、换了另一条线路
 * 或重新发起预览。旧响应若被落地，会把上一线路的令牌用到这一线路上。
 *
 * Args:
 *   current: 当前最新代号。
 *   started: 本次请求发起时记录的代号。
 */
export function isCurrentRequest(current: number, started: number): boolean {
  return current === started;
}

/** 只允许最新一次请求的响应落地。 */
export type RequestOwner = {
  /** 登记一次新请求，返回它的代号。 */
  begin: () => number;
  /** 该代号的响应是否仍应被采纳。 */
  owns: (started: number) => boolean;
  /** 作废在途请求：卸载或重挂载后，先前发出的响应不再落地。 */
  dispose: () => void;
};

/**
 * 创建请求归属守卫。
 *
 * 弹窗关闭或换线路后，先前发出的预览/删除仍可能返回；若照单落地，
 * 就会出现「上一线路的提示出现在这一线路上」这类串线。守卫同时看代号与存活标记。
 *
 * dispose 只推进代号、不设永久开关：StrictMode 与热更新会先 cleanup 再 setup
 * 同一个实例，若把存活标记置为 false 并复用，重挂载后的新请求会被自己判为过期，
 * 预览永远停在加载态。推进代号既能作废在途响应，又不影响后续新请求。
 */
export function createRequestOwner(): RequestOwner {
  let current = 0;
  return {
    begin: () => { current += 1; return current; },
    owns: (started: number) => started === current,
    dispose: () => { current += 1; },
  };
}

/**
 * 移除失败后该做什么：所有 409 都必须重新预览，不给绕过入口。
 *
 * Args:
 *   status: 响应状态码。
 */
export function shouldRepreview(status: number): boolean {
  return status === 409;
}
