// The tasks page laid out as the game's mission panel: shared task rows by category, a goal list, a bottom item bar of the
// delivered files and one foot bar whose only yellow key is the decision the selection waits on.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TasksBase } from '../../src/data/tasksBase';
import { APPROVALS, DELIVERIES, GOALS, NOW, pick, QUESTIONS, TASKS } from '../../src/mock/fixtures';
import { DLV_T1_V1, DLV_T1_V2, T1, T3 } from '../../src/mock/fixtures/ids';
import { createTasksActions } from '../../src/pages/tasks/actions';
import { Artifacts } from '../../src/pages/tasks/Artifacts';
import { buildCards } from '../../src/pages/tasks/board';
import { BottomBar, type BottomBarProps } from '../../src/pages/tasks/Bottom';
import { Group } from '../../src/pages/tasks/List';
import { deriveView, emptyLocal, type TasksView } from '../../src/pages/tasks/model';
import { runGroups, schedGroups } from '../../src/pages/tasks/rows';
import type { TaskDesk } from '../../src/pages/tasks/useTaskDesk';
import { actionDeps, mountTaskDetail } from './taskDetailMount';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const noop = () => {};
const base = (over: Partial<TasksBase> = {}): TasksBase => ({ tasks: TASKS, deliveries: DELIVERIES, sessions: [], approvals: APPROVALS, questions: QUESTIONS, goals: GOALS, activeRuns: {}, roleMissing: false, ...over });
const view = (over: Partial<TasksBase> = {}): TasksView => deriveView(base(over), emptyLocal());

const foot = (v: TasksView, id: string, over: Partial<BottomBarProps> = {}) => {
  const desk = { view: v, actions: createTasksActions(actionDeps(v)), nativeOff: {}, busy: false } as unknown as TaskDesk;
  const p: BottomBarProps = { tab: 'run', empty: false, newLabel: '派发任务', onNew: noop, draft: null, problem: null, busy: false, onCancel: noop, onSubmit: noop, task: pick(v.tasks, id), desk, dev: false, schedule: null, onNote: noop, onAgain: noop, onGoChat: noop, onEdit: noop, onRunNow: noop, runOff: null, runBusy: false, onDelete: noop, reject: false, onReject: noop, ...over };
  return render(<BottomBar {...p} />);
};

describe('tasks list: shared rows by category', () => {
  it('a row waiting on you is yellow, one she is doing blue, a schedule green; the selected one is pressed', () => {
    const v = view();
    const groups = runGroups(v, buildCards(v, NOW), NOW);
    const wait = groups.find((g) => g.key === 'wait')!;
    const run = groups.find((g) => g.key === 'run')!;
    render(
      <>
        <Group group={wait} start={0} selected={wait.rows[0]!.id} onSelect={noop} />
        <Group group={run} start={0} selected={null} onSelect={noop} />
      </>,
    );
    const first = document.querySelector(`[data-row="${wait.rows[0]!.id}"]`)!;
    expect(first.getAttribute('data-stub')).toBe('Row');
    expect(first.getAttribute('data-category')).toBe('yours');
    expect(first.getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector(`[data-row="${run.rows[0]!.id}"]`)!.getAttribute('data-category')).toBe('doing');
    cleanup();
    const sched = schedGroups([{ schedule_id: 's1', title: '日报', instruction: '', trigger: { kind: 'daily', at: '09:00', weekdays: [] }, enabled: true, created_from: 'user', accepted_at: null, next_run_at: null, last_run_at: null, last_job_id: null, scope_id: null, conversation_id: null, last_error: null }], NOW);
    render(<Group group={sched[0]!} start={0} selected={null} onSelect={noop} />);
    expect(document.querySelector('[data-row="s1"]')!.getAttribute('data-category')).toBe('timed');
  });
});

describe('tasks foot bar: one yellow key, the decision the task waits on', () => {
  it('a version to review alone puts 接受 v2 as the yellow key beside 驳回; with her question open nothing in the bar is yellow', () => {
    const onReject = vi.fn();
    foot(view({ questions: [] }), T1, { onReject });
    const bar = document.querySelector('[data-tasks-bar]') as HTMLElement;
    expect(bar.querySelector('[data-stub="FootBar"]')).not.toBeNull();
    const keys = bar.querySelectorAll('[data-stub="YellowKey"]');
    expect(keys).toHaveLength(1);
    expect(keys[0]!.textContent).toContain('接受 v2');
    fireEvent.click(within(bar).getByRole('button', { name: '驳回' }));
    expect(onReject).toHaveBeenCalled();
    cleanup();
    foot(view(), T1);
    const asked = document.querySelector('[data-tasks-bar]') as HTMLElement;
    expect(asked.querySelectorAll('[data-stub="YellowKey"], [data-variant="primary"]')).toHaveLength(0);
    expect(within(asked).getByRole('button', { name: '接受 v2' })).toBeTruthy();
  });

  it('驳回 opens the note box in the detail, and 收起 closes it', () => {
    const onReject = vi.fn();
    mountTaskDetail(pick(TASKS, T1), base({ questions: [] }), emptyLocal(), { reject: true, onReject });
    expect(screen.getByRole('textbox')).toBeTruthy();
    cleanup();
    mountTaskDetail(pick(TASKS, T1), base({ questions: [] }), emptyLocal(), { reject: false, onReject });
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});

describe('tasks detail: goal list', () => {
  it('the finished steps merge into one dim row and the step she is on is the current one', () => {
    const { container } = mountTaskDetail(pick(TASKS, T3), base());
    const items = within(container.querySelector('[role="list"]') as HTMLElement).getAllByRole('listitem');
    expect(items[0]!.getAttribute('data-s')).toBe('completed');
    expect(items[0]!.textContent).toContain('读取 10 月账单');
    expect(items[0]!.textContent).toContain('按类别归类');
    expect(items[1]!.getAttribute('data-cur')).toBe('');
    expect(items[1]!.textContent).toContain('汇总金额');
    expect(items).toHaveLength(4);
  });
});

describe('tasks detail: the bottom item bar of delivered files', () => {
  it('each file is a cell with its version in the corner; the ones already opened are dimmed', () => {
    const v2 = pick(DELIVERIES, DLV_T1_V2);
    const arts = v2.artifacts.map((a, i) => ({ ...a, opened: i === 0 }));
    render(<Artifacts deliveries={[pick(DELIVERIES, DLV_T1_V1), { ...v2, artifacts: arts }]} canReveal={false} nativeOff={{}} onOpen={noop} onReveal={noop} onCopy={noop} onRevert={noop} />);
    const cells = within(screen.getByRole('group', { name: '产物' })).getAllByRole('button');
    expect(cells.map((c) => c.querySelector('[data-ver]')?.textContent)).toEqual(arts.map((a) => `v${a.version}`));
    expect(cells.map((c) => c.hasAttribute('data-seen'))).toEqual(arts.map((a) => a.opened));
  });
});
