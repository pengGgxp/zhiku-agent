import test from "node:test";
import assert from "node:assert/strict";
import { appendReadingQuote, mentionToken } from "../features/chat/message-mentions.ts";
import { prepareTurn } from "../features/chat/chat-draft.ts";
import { passageOffset } from "../features/knowledge/passage.ts";

test("相同段落按服务端码点定位，范围不符时不猜测", () => {
  const text = "📄预算\n预算";
  assert.equal(passageOffset(text, { text: "预算", char_start: 4, char_end: 6 }), 5);
  assert.equal(passageOffset(text, { text: "预算", char_start: 0, char_end: 2 }), undefined);
  assert.equal(passageOffset(text, { text: "旧版本", char_start: 0, char_end: 3 }), undefined);
  assert.equal(passageOffset(text, { text: "📄预算", char_start: 1, char_end: 4 }), 0);
});

const doc = { kind: "document", id: "a", filename: "预算.md", knowledge_base_id: "k", knowledge_base_name: "项目" };

test("划词保留已有草稿，连续引用不重复添加来源", () => {
  const first = appendReadingQuote({ text: "请核对📄", mentions: [] }, doc, "报价\r\n付款方式");
  const next = appendReadingQuote(first, doc, "交付日期");
  assert.equal(next.text, `请核对📄\n${mentionToken(doc)}\n> 报价\n> 付款方式\n> 交付日期\n`);
  const { start, end } = next.mentions[0];
  assert.equal(next.text.slice(start, end), mentionToken(doc));
  assert.deepEqual(prepareTurn(next.text, next.mentions).turnDocumentMentions, [doc]);
});

test("新一轮引用重新带上来源，同名不同文档不合并", () => {
  const first = appendReadingQuote({ text: "", mentions: [] }, doc, "第一版");
  const next = appendReadingQuote(first, { ...doc, id: "b" }, "第二版");
  assert.deepEqual(next.mentions.map(item => item.id), ["a", "b"]);
  assert.equal(first.mentions.length, 1);
});
