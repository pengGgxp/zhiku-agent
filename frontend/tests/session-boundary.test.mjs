import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBindings, transform } from 'next/dist/build/swc/index.js';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
await loadBindings();
const { code } = await transform(read('../features/auth/session.tsx'), {
  filename: 'session.tsx', swcrc: false,
  jsc: { target: 'es2022', parser: { syntax: 'typescript', tsx: true } },
  module: { type: 'commonjs' },
});
const session = {};
new Function('require', 'exports', code)(createRequire(import.meta.url), session);

test('会话消费者只能读取所在 Provider 的账号', () => {
  function Consumer() { return session.useAuth().session.user.id; }
  const render = id => renderToStaticMarkup(createElement(session.AuthContext.Provider,
    { value: { session: { user: { id } } } }, createElement(Consumer)));
  assert.equal(render('alice'), 'alice');
  assert.equal(render('bob'), 'bob');
  assert.throws(() => renderToStaticMarkup(createElement(Consumer)), /Missing authenticated account/);
});

test('上传按账号重新挂载并隔离本地任务键', () => {
  assert.match(read('../features/auth/auth.tsx'), /<DocumentUploadProvider key=\{session\.user\.id\}/);
  const uploads = read('../features/knowledge/uploads/document-uploads.tsx');
  assert.match(uploads, /from "\.\.\/\.\.\/auth\/session"/);
  assert.ok(uploads.includes('`rag-uploads-v1:${session.user.id}`'));
});
