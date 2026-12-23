import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { runInNewContext } from 'node:vm';

// 直接执行分页回调，用可控的响应顺序验证迟到请求不会覆盖当前列表。
const source = readFileSync(new URL('../features/chat/use-conversation-history.ts', import.meta.url), 'utf8');
const callback = source.match(/const refreshList = useCallback\((async [\s\S]*?\n  }), \[userId\]\);/)[1];

test('历史分页忽略迟到结果、去重，切换账号后不写回', async () => {
  const pending = [];
  let rows = [];
  const scope = { current: 'a' };
  const refresh = runInNewContext(stripTypeScriptTypes(`(${callback})`), {
    userId: 'a', historyScope: scope, historyEpoch: { current: 0 },
    request: () => new Promise(resolve => pending.push(resolve)),
    setConversations: update => { rows = update(rows); },
    setHistoryError: () => {}, setHistoryLoading: () => {}, setHistoryCursor: () => {},
  });
  const stale = refresh();
  const current = refresh();
  pending[1]({ items: [{ id: '1' }] });
  await current;
  pending[0]({ items: [{ id: 'old' }] });
  await stale;
  const more = refresh('next');
  pending[2]({ items: [{ id: '1' }, { id: '2' }] });
  await more;
  const previousAccount = refresh();
  scope.current = 'b';
  pending[3]({ items: [{ id: 'other' }] });
  await previousAccount;
  assert.deepEqual(Array.from(rows, row => row.id), ['1', '2']);
});
