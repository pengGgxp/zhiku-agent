import test from 'node:test';
import assert from 'node:assert/strict';
import { latestWorkChange } from '../features/workspace/work-reference.ts';
import { registerHooks } from 'node:module';

// Node 直接执行测试时为打包器的相对导入补全扩展名。
const hook = registerHooks({ resolve(id, context, next) {
  return next(id === './conversation-display' ? `${id}.ts` : id, context);
} });
const { applyMessageEvent, upsert, recoveryStatus } = await import('../features/chat/message-stream.ts');
hook.deregister();

test('同一工具回放和旧版本不会覆盖已确认的作品，其他作品不触发刷新', () => {
  const work = { kind: 'audio', id: 'a' };
  const change = (version, work_id = 'a') => ({ kind: 'audio', work_id, version });
  const event = (message, ref, call_id = 'edit') => applyMessageEvent(message, 'r', 'tool_result',
    { call_id, status: 'completed', work_change: ref });
  const saved = event({ request_id: 'r', content: '' }, change(4));
  assert.equal(event(saved, change(4)), saved);
  assert.equal(event(saved, change(2)), saved);
  const recovered = JSON.parse(JSON.stringify(event(saved, change(7, 'b'), 'other')));
  assert.deepEqual(latestWorkChange(work, [recovered, event(saved, change(3), 'late')]), change(4));
  assert.equal(latestWorkChange(undefined, [saved]), undefined);
});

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
