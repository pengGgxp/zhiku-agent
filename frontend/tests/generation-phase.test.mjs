import test from 'node:test';
import assert from 'node:assert/strict';
import { generationPhase } from '../features/chat/generation-phase.ts';

test('检索、工具执行与生成阶段保留各自文案', () => {
  assert.equal(generationPhase('phase', { phase: 'retrieving' }), '正在检索资料…');
  assert.equal(generationPhase('tool_started', {}), '正在执行工具…');
  assert.equal(generationPhase('tool_started', { label: '搜索' }), '正在执行搜索…');
  assert.equal(generationPhase('delta', {}), '正在生成回答…');
});

test('引用与重连事件不覆盖已有阶段', () => {
  assert.equal(generationPhase('sources', {}), undefined);
  assert.equal(generationPhase('model_recovering', {}), undefined);
});
