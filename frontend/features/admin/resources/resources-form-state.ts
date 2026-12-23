/** 能力资源四个管理页共用的表单与提交反馈逻辑。
 *
 * 联网搜索、存储、云电脑都是「读取当前配置 → 编辑草稿 → 保存 / 敏感操作」的表单页，
 * 反馈要求一致：未保存不得显示为已保存、提交失败保留草稿、版本冲突（409）提示重新加载、
 * 敏感操作（清除密钥、付费测试）先确认后执行（docs/admin-experience.md 第 5、6、7 节）。
 *
 * 这里抽取可脱离 React 直接单测的纯逻辑，页面组件只负责渲染与绑定。
 */

import { ApiError } from "../../../lib/http/api";

/** 一条用户可见的操作回执。 */
export type Feedback = {
  /** 成功回执文案；为空表示无成功提示。 */
  notice: string;
  /** 失败回执文案；为空表示无错误提示。 */
  error: string;
  /** 是否为版本冲突（409），需要管理员确认后重新加载。 */
  conflict: boolean;
};

/** 创建一条空回执。 */
export function emptyFeedback(): Feedback {
  return { notice: "", error: "", conflict: false };
}

/** 从请求异常中解析失败文案与是否冲突，失败文案说明发生了什么和可执行的下一步。 */
export function errorFeedback(reason: unknown, fallback: string): Feedback {
  return {
    notice: "",
    error: reason instanceof Error && reason.message ? reason.message : fallback,
    conflict: reason instanceof ApiError && reason.status === 409,
  };
}

/**
 * 计算草稿相对已保存版本是否发生变化。
 *
 * Args:
 *   draft: 当前编辑草稿。
 *   saved: 最近一次已保存（或服务端返回）的版本。
 *
 * Returns:
 *   两者存在实质差异时返回 true，用于「有未保存的修改」与保存按钮可用性。
 */
export function isDirty(draft: unknown, saved: unknown): boolean {
  return JSON.stringify(draft) !== JSON.stringify(saved);
}
