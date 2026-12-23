import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeHeldText, prepareTurn } from '../features/chat/chat-draft.ts';

test('恢复排队消息时空项不增加分隔符，前插与追加都校正引用位置', () => {
  const draft = { text: '@a', mentions: [{ start: 0, end: 2, kind: 'resource', path: 'a' }] };
  const entries = [{ id: '1', text: '' }, { id: '2', text: '问' }];
  const before = mergeHeldText(draft, entries, true);
  assert.equal(before.text, '问\n\n@a');
  assert.equal(before.mentions[0].start, 3);
  assert.equal(before.mentions[0].end, 5);
  const after = mergeHeldText(draft, entries, false);
  assert.equal(after.text, '@a\n\n问');
  assert.equal(after.mentions[0].start, 0);
});

test('发送去除首尾空格，按原文顺序提交引用，保留恢复所需位置', () => {
  const mentions = [ { kind: 'document', id: 'b', start: 5, end: 7 }, { kind: 'document', id: 'a', start: 2, end: 4 } ];
  const turn = prepareTurn('  @a @b ', mentions);
  assert.equal(turn.query, '@a @b');
  assert.deepEqual(turn.turnDocumentMentions, [{ kind: 'document', id: 'a' }, { kind: 'document', id: 'b' }]);
  assert.deepEqual(turn.turnDraftMentions.map(x => x.start), [3, 0]);
  assert.equal(mentions[0].start, 5);
});
