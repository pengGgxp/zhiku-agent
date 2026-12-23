import assert from 'node:assert/strict';
import test from 'node:test';
import { readSelection, toId, toPath } from '../features/resources/willow/willow-selection.ts';

test('多选仅读取活动面板，过滤失效项并保留修订号', () => {
  const result = readSelection({
    getState: () => ({ activePanel: 1, panels: [{}, { path: '/资料', selected: ['a', 'gone', 'b'] }] }),
    getFile: id => id === 'gone' ? null : { id: `/资料/${id}`, type: id === 'a' ? 'folder' : 'file', revision: 'v1' },
  });
  assert.equal(result.path, '资料');
  assert.deepEqual(result.entries.map(x => [x.kind, x.path, x.revision]),
    [['directory', '资料/a', 'v1'], ['file', '资料/b', 'v1']]);
  assert.equal(toPath(toId('')), '');
});
