// @vitest-environment node
import { expect, it } from 'vitest';
import { effectiveState, sortPending } from '../../src/domain';

const X = 'task:x' as const;

it('a task that waits for the user in any of its sources reads as waiting', () => {
  expect(effectiveState({ id: X, status: 'waiting_user' })).toBe('waiting');
  expect(effectiveState({ id: X, status: 'running' }, { activeRuns: { [X]: { state: 'awaiting_input' } } })).toBe('waiting');
  expect(effectiveState({ id: X, status: 'running' }, { sessions: [{ task_id: X, state: 'awaiting_approval' }] })).toBe('waiting');
  expect(effectiveState({ id: X, status: 'running' }, { pending: [{ task_id: X }] })).toBe('waiting');
  expect(effectiveState({ id: X, status: 'running' }, { pending: [{ task_id: X, resolved: true }] })).toBe('running');
});

it('a finished coding task the user wrote to reads as running while its session works, then as done', () => {
  const at = (state: 'thinking' | 'idle') => effectiveState({ id: X, status: 'succeeded' }, { sessions: [{ task_id: X, state }] });
  expect([at('thinking'), at('idle')]).toEqual(['running', 'done']);
});

it('pending items: approvals about to run out first, then dangerous ones, then less time left, then the longest wait', () => {
  const items = [
    { id: 'q-new', kind: 'question' as const, since: 300 },
    { id: 'q-old', kind: 'question' as const, since: 100 },
    { id: 'a-30', kind: 'approval' as const, seconds_left: 30, since: 200 },
    { id: 'a-danger', kind: 'approval' as const, dangerous: true, seconds_left: 50, since: 250 },
    { id: 'a-10', kind: 'approval' as const, seconds_left: 10, since: 260 },
  ];
  expect(sortPending(items).map((x) => x.id)).toEqual(['a-10', 'a-danger', 'a-30', 'q-old', 'q-new']);
});
