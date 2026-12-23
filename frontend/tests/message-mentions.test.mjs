import assert from 'node:assert/strict';
import test from 'node:test';
import { mentionRanges, mentionToken, pruneMentions, storedMentions } from '../features/chat/message-mentions.ts';

const doc = { kind: 'document', filename: '说明', knowledge_base_name: '项目' };

test('旧消息中同一文档的全称优先，重复的普通文本不变成引用', () => {
  const text = '@说明（项目）与@说明';
  const parts = mentionRanges(text, [doc]);
  assert.deepEqual(parts, [{ text: '@说明（项目）', mention: doc }, { text: '与@说明' }]);
});

test('知识库和资源引用按原文位置排列，不按返回数组分组', () => {
  const items = storedMentions({ knowledge_base_mentions: [{ name: '库', start: 6, end: 12 }],
    resource_mentions: [{ path: '图', start: 0, end: 5 }] });
  const parts = mentionRanges('@资源/图 @知识库/库', items);
  assert.deepEqual(parts.filter(x => x.mention).map(x => x.mention.kind), ['resource', 'knowledge_base']);
  assert.equal(parts.map(x => x.text).join(''), '@资源/图 @知识库/库');
});

test('编辑引用前的文字保留绑定，修改引用内部则解除绑定', () => {
  const token = mentionToken(doc);
  const item = { ...doc, start: 0, end: token.length };
  assert.deepEqual(pruneMentions(token, `请看${token}`, 2, [item]), [{ ...item, start: 2, end: token.length + 2 }]);
  assert.deepEqual(pruneMentions(token, token.replace('说明', '介绍'), 3, [item]), []);
});
