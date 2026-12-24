import { describe, expect, it } from 'vitest';
import { failMessage } from '../../src/pages/tasks/actions';
import { stoppable, versionOf } from '../../src/domain';
import { indexActiveRuns } from '../../src/domain/adapt';
import { APPROVALS, DELIVERIES, NOW, QUESTIONS, SESSIONS, TASKS, WIRE_RUNS } from '../../src/mock/fixtures';
import type { TasksBase } from '../../src/data/tasksBase';
import { deriveView, emptyLocal, pendingOf, stopMark } from '../../src/pages/tasks/model';
import { A2, S_C07A, T1, T2, T3 } from '../../src/mock/fixtures/ids';

const ACTIVE_RUNS = indexActiveRuns(WIRE_RUNS, TASKS);

const base: TasksBase = {
  tasks: TASKS,
  deliveries: DELIVERIES,
  sessions: SESSIONS,
  approvals: APPROVALS,
  questions: QUESTIONS,
  activeRuns: ACTIVE_RUNS,
  roleMissing: false,
};

describe('task page model', () => {
  it('a stopped task drops its pending items and live run', () => {
    const t2 = TASKS.find((t) => t.id === T2)!;
    const view = deriveView(base, { ...emptyLocal(), stopped: { [T2]: { at: NOW, mark: stopMark(t2, base) } } });
    expect(view.effective[T2]).toBe('stopped');
    expect(view.pending.some((p) => p.task_id === T2)).toBe(false);
    expect(view.activeRuns[T2]).toBeUndefined();
  });

  it('a stop no longer masks the task once its session runs a newer turn: the session and its approval show', () => {
    const t2 = TASKS.find((t) => t.id === T2)!;
    const before = { ...base, sessions: SESSIONS.map((s) => (s.id === S_C07A ? { ...s, state: 'running' as const, since: NOW - 120_000 } : s)) };
    const local = { ...emptyLocal(), stopped: { [T2]: { at: NOW - 60_000, mark: stopMark(t2, before) } } };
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

  it('a question answered here shows again once it comes back at a new version', () => {
    const q = QUESTIONS[0]!;
    const local = { ...emptyLocal(), resolved: { [versionOf(q)]: true as const } };
    const shown = (generation: number) => deriveView({ ...base, questions: [{ ...q, generation }] }, local).pending.some((p) => p.id === q.id);
    expect([shown(q.generation), shown(q.generation + 1)]).toEqual([false, true]);
  });

  it('stop is offered only where agentd can stop: not on a finished role job, not on an idle own session', () => {
    const view = deriveView(base, emptyLocal());
    const job = TASKS.find((t) => t.id === T1)!;
    expect(stoppable({ ...job, status: 'succeeded' }, view)).toBe(false);
    expect(stoppable({ ...job, status: 'running' }, view)).toBe(true);
    const code = TASKS.find((t) => t.id === T2)!;
    expect(stoppable(code, view)).toBe(true);
    expect(stoppable(code, { sessions: view.sessions.map((s) => (s.id === S_C07A ? { ...s, state: 'idle' as const } : s)) })).toBe(false);
  });

  it('a character ledger task offers stop only in the states its cancel route accepts', () => {
    const job = TASKS.find((t) => t.id === T1)!;
    const character = { ...job, target: 'character' as const, task_id: 't1', job_id: null };
    expect(stoppable({ ...character, status: 'running' }, { sessions: [] })).toBe(true);
    for (const status of ['waiting_user', 'queued'] as const) expect(stoppable({ ...character, status }, { sessions: [] })).toBe(false);
  });
});

it('a refused bridge op says its sentence without its code', () => {
  expect(failMessage(Object.assign(new Error('failed: 未能跳转'), { code: 'failed', detail: '未能跳转' }))).toBe('操作未完成：未能跳转');
});
