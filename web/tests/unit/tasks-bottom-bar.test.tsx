// The task page's bottom bar keeps one entry per action: the topic link under a role task's title, a proposal's own 编辑后再启用.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { Schedule } from '../../src/domain/schedules';
import { NOW, pick, TASKS } from '../../src/mock/fixtures';
import { T1 } from '../../src/mock/fixtures/ids';
import { BottomBar, type BottomBarProps } from '../../src/pages/tasks/Bottom';
import { deriveView, emptyLocal } from '../../src/pages/tasks/model';
import type { TaskDesk } from '../../src/pages/tasks/useTaskDesk';

afterEach(cleanup);

const noop = () => {};
const view = deriveView({ tasks: TASKS, deliveries: [], sessions: [], approvals: [], questions: [], goals: [], activeRuns: {}, roleMissing: false }, emptyLocal());
const desk = { view, actions: { onTask: () => noop }, local: emptyLocal(), nativeOff: {} } as unknown as TaskDesk;
const base: BottomBarProps = { tab: 'run', empty: false, newLabel: '派发任务', onNew: noop, draft: null, problem: null, busy: false, onCancel: noop, onSubmit: noop, task: null, desk, dev: false, schedule: null, onNote: noop, onAgain: noop, onGoChat: noop, onEdit: noop, onRunNow: noop, runOff: null, runBusy: false, onDelete: noop };
const sched = (o: Partial<Schedule>): Schedule => ({
  schedule_id: 'sch-1', title: '早班提醒', instruction: '', trigger: { kind: 'daily', at: '09:00', weekdays: [] }, enabled: false, created_from: 'user',
  accepted_at: null, next_run_at: null, last_run_at: null, last_job_id: null, scope_id: null, conversation_id: null, last_error: null, ...o,
});

describe('tasks bottom bar', () => {
  it('a role task from a topic has no icon key into the chat: the link under its title opens it', () => {
    const task = { ...pick(view.tasks, T1), source: 'role' as const, conversation_id: 'conv-1' };
    render(<BottomBar {...base} task={task} />);
    expect(screen.queryByRole('button', { name: '在对话中打开' })).toBeNull();
  });

  it('her unhandled proposal offers no 编辑 below; an accepted one does', () => {
    const ui = render(<BottomBar {...base} tab="sched" schedule={sched({ created_from: 'agent_proposal' })} />);
    expect(screen.queryByRole('button', { name: '编辑' })).toBeNull();
    ui.unmount();
    render(<BottomBar {...base} tab="sched" schedule={sched({ created_from: 'agent_proposal', accepted_at: NOW })} />);
    expect(screen.getByRole('button', { name: '编辑' })).toBeTruthy();
  });

  it('a schedule says what a delete takes with it in the delete dialog, not in the bar', () => {
    render(<BottomBar {...base} tab="sched" schedule={sched({})} />);
    expect(screen.queryByText(/运行记录/)).toBeNull();
  });
});
