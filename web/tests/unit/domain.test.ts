// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { effectiveState, sortPending } from '../../src/domain';

const X = 'task:x' as const;

describe('effectiveState', () => {
  it('puts needs_review, awaiting runs, awaiting sessions and open pending items into waiting', () => {
    expect(effectiveState({ id: X, status: 'needs_review' })).toBe('waiting');
    expect(effectiveState({ id: X, status: 'running' }, { activeRuns: { [X]: { state: 'awaiting_input' } } })).toBe('waiting');
    expect(effectiveState({ id: X, status: 'running' }, { sessions: [{ task_id: X, state: 'awaiting_approval' }] })).toBe('waiting');
    expect(effectiveState({ id: X, status: 'running' }, { sessions: [{ task_id: X, state: 'awaiting_input' }] })).toBe('waiting');
    expect(effectiveState({ id: X, status: 'running' }, { pending: [{ task_id: X }] })).toBe('waiting');
    expect(effectiveState({ id: X, status: 'running' }, { pending: [{ task_id: X, resolved: true }] })).toBe('running');
  });

  it('maps the remaining statuses', () => {
    expect(effectiveState({ id: X, status: 'queued' })).toBe('running');
    expect(effectiveState({ id: X, status: 'succeeded' })).toBe('done');
    expect(effectiveState({ id: X, status: 'failed' })).toBe('failed');
    expect(effectiveState({ id: X, status: 'interrupted' })).toBe('stopped');
    expect(effectiveState({ id: X, status: 'cancelled' })).toBe('stopped');
    expect(effectiveState({ id: X, status: 'running' }, { sessions: [{ task_id: X, state: 'idle' }] })).toBe('idle');
    expect(effectiveState({ id: X, status: 'running' }, { sessions: [{ task_id: X, state: 'error' }] })).toBe('failed');
  });
});

describe('sortPending', () => {
  it('orders urgent approvals first, then dangerous, then less time left, then waited longer', () => {
    const items = [
      { id: 'review-new', kind: 'review' as const, since: 300 },
      { id: 'q-old', kind: 'question' as const, since: 100 },
      { id: 'a-30', kind: 'approval' as const, seconds_left: 30, since: 200 },
      { id: 'a-danger', kind: 'approval' as const, dangerous: true, seconds_left: 50, since: 250 },
      { id: 'a-10', kind: 'approval' as const, seconds_left: 10, since: 260 },
    ];
    expect(sortPending(items).map((x) => x.id)).toEqual(['a-10', 'a-danger', 'a-30', 'q-old', 'review-new']);
    expect(items[0]?.id).toBe('review-new');
  });

  it('only approvals that can still be decided are promoted', () => {
    const items = [
      { id: 'a-danger', kind: 'approval' as const, dangerous: true, seconds_left: 40, since: 100 },
      { id: 'q-5', kind: 'question' as const, seconds_left: 5, since: 200 },
      { id: 'a-expired', kind: 'approval' as const, seconds_left: 0, since: 300 },
    ];
    expect(sortPending(items).map((x) => x.id)).toEqual(['a-danger', 'a-expired', 'q-5']);
  });
});
