// 诊断 › 管道: the nodes a turn is counted on, from agentd's own result and where it failed.
import { expect, it } from 'vitest';
import type { Turn } from '../../src/domain';
import { flowOf, type NodeId } from '../../src/pages/diag/flow';
import { sourceLabel } from '../../src/pages/diag/model';

const turn = (id: string, source: string, result: Turn['result'], trace_result?: string): Turn => ({
  id, turn_id: id, started_at: 1000, source, result, ...(trace_result ? { trace_result } : {}), duration_ms: 0, stages: [], marks: [],
});

const flow = (turns: Turn[], failAt: Record<string, NodeId> = {}) =>
  flowOf({ turns, decisions: [], since: 0, failAt, voiceDown: false, approvals: 0, hookSub: '' }).nodes;
const node = (nodes: ReturnType<typeof flow>, id: NodeId) => nodes.find((n) => n.id === id)!;

it('a turn that only produced text, or a background run, is not counted on speech, playback or motion', () => {
  const nodes = flow([turn('a', 'text', 'ok', 'text_generated'), turn('b', 'background', 'ok', 'completed')]);
  expect(node(nodes, 'line').stat?.count).toBe(2);
  expect(['tts', 'play', 'motion'].map((id) => node(nodes, id as NodeId).stat)).toEqual([null, null, null]);
});

it('a turn started by a tap on her is named, not shown as its id', () => {
  expect(sourceLabel('tap')).toBe('点击角色');
});

it('an observation that failed is marked on the observation node, not on motion', () => {
  const user = flow([turn('a', 'text', 'failed', 'failed')], { a: 'obs' });
  expect(node(user, 'motion').stat).toBeNull();
  expect(node(user, 'obs').state).toBe('fail');
  expect(node(flow([turn('b', 'proactive', 'failed', 'failed')], { b: 'obs' }), 'obs').state).toBe('fail');
});
