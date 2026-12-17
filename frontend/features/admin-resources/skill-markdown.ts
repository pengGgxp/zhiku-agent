/** Skill 指令正文的 YAML 前言与正文拆分。
 *
 * Skill 的 `markdown` 由「YAML 前言 + 正文」组成；编辑时分别修改元数据与正文，
 * 保留原始分隔符与换行风格，避免手改整段文本引入格式错误。纯函数，便于直接单测。
 */

export type SkillMarkdownParts = {
  metadata: string;
  body: string;
  opening: string;
  separator: string;
  hasFrontmatter: boolean;
};

const FRONTMATTER = /^(\uFEFF?---[^\S\r\n]*\r?\n)([\s\S]*?)(\r?\n---[^\S\r\n]*(?:\r?\n|$))/;

/** 拆分 Skill 的 YAML 前言与正文。
 *
 * Args:
 *   markdown: 完整 Skill markdown。
 *
 * Returns:
 *   前言、正文、原始分隔符及是否存在前言。
 */
export function splitSkillMarkdown(markdown: string): SkillMarkdownParts {
  const match = FRONTMATTER.exec(markdown);
  if (!match) return { metadata: "", body: markdown, opening: "", separator: "", hasFrontmatter: false };
  return {
    metadata: match[2],
    body: markdown.slice(match[0].length),
    opening: match[1],
    separator: match[3],
    hasFrontmatter: true,
  };
}

/** 更新 Skill markdown 的指定部分，保留另一部分与原分隔符。
 *
 * Args:
 *   original: 原始 Skill markdown。
 *   field: 要更新的部分，`metadata`（YAML 前言）或 `body`（正文）。
 *   value: 新内容。
 *
 * Returns:
 *   更新后的完整 markdown；原本无前言时按标准格式补出前言。
 */
export function updateSkillMarkdown(
  original: string,
  field: "metadata" | "body",
  value: string,
): string {
  const parts = splitSkillMarkdown(original);
  const metadata = field === "metadata" ? value : parts.metadata;
  const body = field === "body" ? value : parts.body;
  if (parts.hasFrontmatter) return `${parts.opening}${metadata}${parts.separator}${body}`;
  return `---\n${metadata}\n---\n\n${body}`;
}
