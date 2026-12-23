import test from 'node:test';
import assert from 'node:assert/strict';
import { filterLibraries } from '../features/knowledge/library-catalog.ts';

const libraries = [
  { name: 'A', description: 'PDF', tags: [' 产品 '], status: 'ready' },
  { name: 'B', description: 'PDF', tags: ['技术'], status: 'archived' },
  { name: 'C', description: '', tags: ['技术'], status: 'ready' },
];

test('目录同时匹配状态和搜索词，同组标签按任一命中', () => {
  assert.deepEqual(filterLibraries(libraries, 'pdf', ['产品', '技术'], 'ready'), [libraries[0]]);
  assert.deepEqual(filterLibraries(libraries, '技术', [], 'all'), libraries.slice(1));
});
