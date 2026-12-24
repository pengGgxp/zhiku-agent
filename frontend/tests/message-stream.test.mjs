import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// Node 直接执行测试时为打包器的相对导入补全扩展名。
const hook = registerHooks({ resolve(id, context, next) {
  return next(id === './conversation-display' ? `${id}.ts` : id, context);
} });
const { applyMessageEvent, upsert, recoveryStatus } = await import('../features/chat/message-stream.ts');
hook.deregister();

test('重连时撤回失败片段，保留上一轮和工具记录', () => {
  assert.match(recoveryStatus({ category: 'network_wait', attempt: 2, max_attempts: 5 }), /2\/5/);
  const msg = { request_id: 'r', content: '完成\n\n半段', display_blocks: [
    { id: 'a', type: 'text', text: '完成' }, { id: 'tool', type: 'activity' },
    { id: 'b', type: 'text', text: '半段' }] };
  const next = applyMessageEvent(msg, 'r', 'model_resuming', { discard: ['b'] });
  assert.deepEqual(next.display_blocks, msg.display_blocks.slice(0, 2));
  assert.equal(applyMessageEvent(next, 'r', 'delta', { block_id: 'c', text: '半段补全' }).content, '完成\n\n半段补全');
});

test('过期请求不写当前回答，同段续写而不同段分隔', () => {
  const msg = { request_id: 'r', content: '' };
  const delta = { text: '一', block_id: 'a' };
  assert.equal(applyMessageEvent(msg, 'old', 'delta', delta), msg);
  const first = applyMessageEvent(msg, 'r', 'delta', delta);
  const second = applyMessageEvent(first, 'r', 'delta', delta);
  assert.equal(applyMessageEvent(second, 'r', 'delta', { ...delta, block_id: 'b' }).content, '一一\n\n一');
});

test('迟到的执行进度不能覆盖工具终态', () => {
  const msg = { request_id: 'r', tool_events: [{ call_id: 'x', status: 'completed' }] };
  assert.equal(applyMessageEvent(msg, 'r', 'tool_started', { call_id: 'x', status: 'running' }), msg);
});

test('落库消息仅继承同一请求的实时思考文本', () => {
  const msg = { id: 'm', request_id: 'r', display_blocks: [{ id: 't', type: 'thinking' }] };
  const live = { ...msg, display_blocks: [{ ...msg.display_blocks[0], text: '进度' }] };
  assert.equal(upsert([live], msg)[0].display_blocks[0].text, '进度');
  assert.equal(upsert([live], { ...msg, request_id: 'new' })[0].display_blocks[0].text, undefined);
});
