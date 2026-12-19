// A session that went idle is listed as idle, not drawn running.
import { describe, expect, it } from 'vitest';
import { NOW, TASKS } from '../../src/mock/fixtures';
import { S_C07A, T2 } from '../../src/mock/fixtures/ids';
import { buildCards } from '../../src/pages/tasks/board';
import { deriveView, emptyLocal } from '../../src/pages/tasks/model';
import { runGroups } from '../../src/pages/tasks/rows';

describe('task rows of an idle session', () => {
  it('get neither the running ring nor the doing strip', () => {
    const idle = { id: S_C07A, task_id: T2, kind: 'code' as const, own: true, target: 'codex' as const, display_session: null, agent: 'Codex', title: 'companion', state: 'idle' as const, since: NOW, cwd: '~/Endfield/app' };
    const view = deriveView({ tasks: TASKS, deliveries: [], sessions: [idle], approvals: [], questions: [], goals: [], activeRuns: {}, roleMissing: false }, emptyLocal());
    expect(view.effective[T2]).toBe('idle');
    const row = runGroups(view, buildCards(view, NOW), NOW).flatMap((g) => g.rows).find((r) => r.id === T2)!;
    expect(row.state).toContain('空闲');
    expect(row.shape).not.toBe('trk');
    expect(row.category).not.toBe('doing');
  });
});
