import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { loadBindings, transform } from "next/dist/build/swc/index.js";

const source = readFileSync(new URL("../features/resources/document-reader.tsx", import.meta.url), "utf8");
await loadBindings();
const { code: js } = await transform(source.replace('import "./document-reader.css";', ""), {
  filename: "document-reader.tsx", swcrc: false,
  jsc: { target: "es2022", parser: { syntax: "typescript", tsx: true }, transform: { react: { runtime: "automatic" } } },
  module: { type: "commonjs" },
});
const components = {};
new Function("require", "exports", js)(createRequire(import.meta.url), components);
const render = (text, filename) => renderToStaticMarkup(createElement(components.DocumentReader, { text, filename }));

test("知识库与 Markdown 共用 GFM 渲染，TXT 与代码默认保持原文", () => {
  for (const name of [undefined, "文件.md", "README.MARKDOWN"]) {
    const html = render("# 标题\n\n|项|值|\n|---|---|\n|甲|1|\n\n- [x] 完成\n\n脚注[^1]\n\n[^1]: 注解", name);
    for (const tag of ["<h1>标题", "<table>", 'type="checkbox"', "注解"]) assert.ok(html.includes(tag));
  }
  assert.match(render("# 标题", "a.txt"), /源码.*<pre class="resource-plain-text"># 标题/);
  assert.doesNotMatch(render("# 注释", "a.py"), /button|<h1>/);
});

test("不加载外部图片，不执行 HTML，不生成危险链接", () => {
  const html = render("![示例](https://example.org/pixel) [链接](javascript:alert)\n\n<script>1</script>");
  assert.doesNotMatch(html, /<img|<script|javascript:|example.org/);
  assert.match(html, /示例/);
});

test("长文初次只排版首段内容", () => {
  const html = render("字".repeat(33000) + "尾部");
  assert.match(html, /继续阅读/);
  assert.doesNotMatch(html, /尾部/);
});
