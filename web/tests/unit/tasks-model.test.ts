import { describe, expect, it } from 'vitest';
import { countWaiting, effectiveState } from '../../src/domain';
import { ACTIVE_RUNS, APPROVALS, DELIVERIES, GOALS, NOW, PENDING, QUESTIONS, SESSIONS, TASKS } from '../../src/mock/fixtures';
import type { TasksBase } from '../../src/data/tasksBase';
import { stoppable } from '../../src/domain';
import { deriveView, emptyLocal, nextAfter, pendingOf, stopMark } from '../../src/pages/tasks/model';
import { A1, A2, A3, DLV_T1_V2, S_C07A, T1, T2, T3 } from '../../src/mock/fixtures/ids';

const base: TasksBase = {
  tasks: TASKS,
  deliveries: DELIVERIES,
  sessions: SESSIONS,
  approvals: APPROVALS,
  questions: QUESTIONS,
  goals: GOALS,
  activeRuns: ACTIVE_RUNS,
  roleMissing: false,
};

describe('task page model', () => {
  it('tab count and countWaiting agree', () => {
    const view = deriveView(base, emptyLocal());
    expect(view.waiting).toEqual(countWaiting(TASKS, { activeRuns: ACTIVE_RUNS, sessions: SESSIONS, pending: PENDING }));
    expect(view.waiting.items).toBe(PENDING.length);
  });

  it('the 待处理 band starts with the dangerous approval, then the shortest deadline', () => {
    const ids = deriveView(base, emptyLocal()).pending.map((p) => p.id);
    expect(ids.slice(0, 3)).toEqual([A1, A2, A3]);
  });

  it('the next item takes the decided one’s place', () => {
    expect(nextAfter([A1, A2, A3], A1)).toBe(A2);
    expect(nextAfter([A1, A2, A3], A3)).toBe(A2);
    expect(nextAfter([A1], A1)).toBeNull();
  });

  it('accepting the review leaves t1 waiting only on its question', () => {
    const local = { ...emptyLocal(), decided: { [DLV_T1_V2]: { state: 'accepted' as const, at: NOW } } };
    const view = deriveView(base, local);
    expect(view.pending.some((p) => p.kind === 'review')).toBe(false);
    expect(view.tasks.find((t) => t.id === T1)?.status).toBe('accepted');
    expect(view.effective[T1]).toBe('waiting');
  });

  it('a stopped task drops its pending items and live run', () => {
    const t2 = TASKS.find((t) => t.id === T2)!;
    const view = deriveView(base, { ...emptyLocal(), stopped: { [T2]: NOW }, stopMark: { [T2]: stopMark(t2, base) } });
    expect(view.effective[T2]).toBe('stopped');
    expect(view.pending.some((p) => p.task_id === T2)).toBe(false);
    expect(view.activeRuns[T2]).toBeUndefined();
    expect(effectiveState(view.tasks.find((t) => t.id === T2)!, view.ctx)).toBe('stopped');
  });

  it('a stop no longer masks the task once its session runs a newer turn: the session and its approval show', () => {
    const t2 = TASKS.find((t) => t.id === T2)!;
    const before = { ...base, sessions: SESSIONS.map((s) => (s.id === S_C07A ? { ...s, state: 'running' as const, since: NOW - 120_000 } : s)) };
    const local = { ...emptyLocal(), stopped: { [T2]: NOW - 60_000 }, stopMark: { [T2]: stopMark(t2, before) } };
    const view = deriveView(base, local);
    expect(view.tasks.find((t) => t.id === T2)?.status).not.toBe('cancelled');
    expect(view.sessions.some((s) => s.id === S_C07A)).toBe(true);
    expect(pendingOf(view, T2).map((p) => p.id)).toContain(A2);
    expect(view.stopped[T2]).toBeUndefined();
  });

  it('a question from a foreground run (no job, so no task id) belongs to the task whose live run asked it', () => {
    const run = ACTIVE_RUNS[T3]!;
    const asked = { ...QUESTIONS[0]!, id: 'q-foreground', task_id: null, job_id: null, run_id: run.run_id };
    const view = deriveView({ ...base, questions: [...QUESTIONS, asked] }, emptyLocal());
    expect(pendingOf(view, T3).map((p) => p.id)).toContain('q-foreground');
    expect(view.effective[T3]).toBe('waiting');
  });

  it('stop is offered only where agentd can stop: not on a role job waiting for review, not on an idle own session', () => {
    const view = deriveView(base, emptyLocal());
    const job = TASKS.find((t) => t.id === T1)!;
    expect(job.status).toBe('needs_review');
    expect(stoppable(job, view)).toBe(false);
    expect(stoppable({ ...job, status: 'running' }, view)).toBe(true);
    const code = TASKS.find((t) => t.id === T2)!;
    expect(stoppable(code, view)).toBe(true);
    expect(stoppable(code, { sessions: view.sessions.map((s) => (s.id === S_C07A ? { ...s, state: 'idle' as const } : s)) })).toBe(false);
  });
});
