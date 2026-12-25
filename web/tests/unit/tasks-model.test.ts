import { describe, expect, it } from 'vitest';
import { failMessage } from '../../src/pages/tasks/actions';
import { versionOf, type Task } from '../../src/domain';
import { APPROVALS, NOW, pick, QUESTIONS, SESSIONS, TASKS } from '../../src/mock/fixtures';
import type { TasksBase } from '../../src/data/tasksBase';
import { deriveView, emptyLocal, pendingOf, stopMark } from '../../src/pages/tasks/model';
import { doneGroups, endedTasks, runGroups } from '../../src/pages/tasks/rows';
import { parseTasksParams } from '../../src/pages/tasks/params';
import { bareWorkId } from '../../src/domain/ids';
import { A2, S_C07A, T1, T2, T3 } from '../../src/mock/fixtures/ids';

const base: TasksBase = { tasks: TASKS, sessions: SESSIONS, approvals: APPROVALS, questions: QUESTIONS };
const t2 = pick(TASKS, T2);

describe('task page model', () => {
  it('a stopped task drops its pending items', () => {
    const view = deriveView(base, { ...emptyLocal(), stopped: { [T2]: { at: NOW, mark: stopMark(t2, SESSIONS) } } });
    expect(pick(view.tasks, T2)).toMatchObject({ state: 'stopped', ended_at: NOW });
    expect(view.pending.some((p) => p.id === A2)).toBe(false);
  });

  it('a stop no longer masks the task once its session runs a newer turn: the session and its approval show', () => {
    const before = SESSIONS.map((s) => (s.id === S_C07A ? { ...s, since: NOW - 120_000 } : s));
    const view = deriveView(base, { ...emptyLocal(), stopped: { [T2]: { at: NOW - 60_000, mark: stopMark(t2, before) } } });
    expect(pick(view.tasks, T2).state).toBe('waiting');
    expect(pendingOf(view, pick(view.tasks, T2)).map((p) => p.id)).toContain(A2);
  });

  it('a question from a foreground run (no job, so no task id) belongs to the task whose run asked it', () => {
    const task = pick(TASKS, T3);
    const asked = { ...QUESTIONS[0]!, id: 'q-foreground', task_id: null, job_id: null, run_id: task.run_id! };
    const view = deriveView({ ...base, questions: [...QUESTIONS, asked] }, emptyLocal());
    expect(pendingOf(view, task).map((p) => p.id)).toEqual(['q-foreground']);
  });

  it('a question answered here shows again once it comes back at a new version', () => {
    const q = QUESTIONS[0]!;
    const local = { ...emptyLocal(), resolved: { [versionOf(q)]: true as const } };
    const shown = (generation: number) => deriveView({ ...base, questions: [{ ...q, generation }] }, local).pending.some((p) => p.id === q.id);
    expect([shown(q.generation), shown(q.generation + 1)]).toEqual([false, true]);
  });
});

describe('what a row says of its state', () => {
  const one = (over: Partial<Task>) => deriveView({ ...base, tasks: [{ ...pick(TASKS, T1), files: [], ...over }], approvals: [], questions: [] }, emptyLocal());

  it.each([
    ['queued', '排队中', 'hatch', 'run'],
    ['running', '进行中', 'trk', 'run'],
    ['waiting', '待处理', 'trkY', 'wait'],
  ] as const)('%s', (state, text, shape, group) => {
    const groups = runGroups(one({ state, run_id: null }), NOW);
    expect(groups.map((g) => [g.key, g.rows.map((r) => [r.state, r.shape])])).toEqual([[group, [[text, shape]]]]);
    expect(endedTasks(one({ state }))).toEqual([]);
  });

  it('names the tool in use in plain words', () => {
    expect(runGroups(one({ state: 'running', run_id: null, tool: 'fileChange' }), NOW)[0]!.rows[0]!.state).toBe('工具执行中 │ 编辑文件');
  });

  it.each([
    ['done', null, '已完成', 'ok'],
    ['failed', 'start_failed', '执行失败', 'forbid'],
    ['stopped', 'user_cancelled', '已停止', 'hatch'],
    ['stopped', 'denied', '已拒绝', 'hatch'],
    ['stopped', 'expired', '已过期', 'hatch'],
    ['stopped', 'restart', '已中断', 'hatch'],
    ['stopped', 'plugin_off', '已中断', 'hatch'],
  ] as const)('%s (%s)', (state, reason, text, shape) => {
    const view = one({ state, reason, ended_at: NOW });
    expect(runGroups(view, NOW)).toEqual([]);
    expect(doneGroups(endedTasks(view), NOW).flatMap((g) => g.rows.map((r) => [r.state, r.shape]))).toEqual([[text, shape]]);
  });
});

it('an older link names the work with a prefix: the page and the landing frame read it without', () => {
  expect(['job', 'task'].map((kind) => parseTasksParams(`?sel=${kind}:${T1}`).sel)).toEqual([T1, T1]);
  expect(bareWorkId(`task-job:${T1}`)).toBe(`task-${T1}`);
  expect(parseTasksParams(`?sel=${S_C07A}`).sel).toBe(S_C07A);
});

it('a refused bridge op says its sentence without its code', () => {
  expect(failMessage(Object.assign(new Error('failed: 未能跳转'), { code: 'failed', detail: '未能跳转' }))).toBe('操作未完成：未能跳转');
});
