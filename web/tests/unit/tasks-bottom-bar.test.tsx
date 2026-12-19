// The task page's bottom bar keeps one entry per action: a proposal's own 编辑后再启用; no 跳转终端 back to this page; new tasks only in 开发者模式.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { Schedule } from '../../src/domain/schedules';
import { NOW, pick, TASKS } from '../../src/mock/fixtures';
import { S_C07A, T2 } from '../../src/mock/fixtures/ids';
import { BottomBar, type BottomBarProps } from '../../src/pages/tasks/Bottom';
import { newDraft } from '../../src/pages/tasks/draft';
import { deriveView, emptyLocal } from '../../src/pages/tasks/model';
import type { TaskDesk } from '../../src/pages/tasks/useTaskDesk';

afterEach(cleanup);

const noop = () => {};
const view = deriveView({ tasks: TASKS, deliveries: [], sessions: [], approvals: [], questions: [], goals: [], activeRuns: {}, roleMissing: false }, emptyLocal());
const desk = { view, actions: { onTask: () => noop }, local: emptyLocal(), nativeOff: {} } as unknown as TaskDesk;
const base: BottomBarProps = { tab: 'run', empty: false, newLabel: '派发任务', onNew: noop, draft: null, problem: null, busy: false, onCancel: noop, onSubmit: noop, task: null, desk, dev: false, schedule: null, onNote: noop, onAgain: noop, onGoChat: noop, onEdit: noop, onRunNow: noop, runOff: null, runBusy: false, onDelete: noop, reject: false, onReject: noop };
const sched = (o: Partial<Schedule>): Schedule => ({
  schedule_id: 'sch-1', title: '早班提醒', instruction: '', trigger: { kind: 'daily', at: '09:00', weekdays: [] }, enabled: false, created_from: 'user',
  accepted_at: null, next_run_at: null, last_run_at: null, last_job_id: null, scope_id: null, conversation_id: null, last_error: null, ...o,
});

describe('tasks bottom bar', () => {
  it('her unhandled proposal offers no 编辑 or 删除定时任务 below; an accepted one does', () => {
    const ui = render(<BottomBar {...base} tab="sched" schedule={sched({ created_from: 'agent_proposal' })} />);
    expect(screen.queryByRole('button', { name: '编辑' })).toBeNull();
    expect(screen.queryByRole('button', { name: '删除定时任务' })).toBeNull();
    expect(screen.getByRole('button', { name: '立即运行' })).toBeTruthy();
    ui.unmount();
    render(<BottomBar {...base} tab="sched" schedule={sched({ created_from: 'agent_proposal', accepted_at: NOW })} />);
    expect(screen.getByRole('button', { name: '编辑' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '删除定时任务' })).toBeTruthy();
  });

  it('a coding session started here offers no 跳转终端, which would only come back to this page', () => {
    const own = { id: S_C07A, task_id: T2, kind: 'code' as const, own: true, target: 'codex' as const, display_session: null, agent: 'Codex', title: 'companion', state: 'running' as const, since: NOW, cwd: '~/Endfield/app' };
    const v = deriveView({ tasks: TASKS, deliveries: [], sessions: [own], approvals: [], questions: [], goals: [], activeRuns: {}, roleMissing: false }, emptyLocal());
    render(<BottomBar {...base} task={pick(v.tasks, T2)} desk={{ ...desk, view: v } as TaskDesk} />);
    expect(screen.getByRole('button', { name: '停止任务' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '跳转终端' })).toBeNull();
  });

  it('offers 派发任务 unmarked to everyone, none without onNew, and 再派一次 only in 开发者模式', () => {
    const ended = view.tasks.find((t) => ['done', 'failed', 'stopped'].includes(view.effective[t.id] ?? ''))!;
    const ui = render(<BottomBar {...base} task={ended} />);
    expect(screen.getByRole('button', { name: /派发任务/ }).querySelector('[data-stub="DevMark"]')).toBeNull();
    expect(screen.queryByRole('button', { name: /再派一次/ })).toBeNull();
    ui.unmount();
    const off = render(<BottomBar {...base} task={ended} onNew={undefined} />);
    expect(screen.queryByRole('button', { name: /派发任务/ })).toBeNull();
    off.unmount();
    render(<BottomBar {...base} task={ended} dev />);
    expect(screen.getByRole('button', { name: /派发任务/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /再派一次/ })).toBeTruthy();
  });

  it('offers no 再派一次 when the page cannot create a task', () => {
    const ended = view.tasks.find((t) => ['done', 'failed', 'stopped'].includes(view.effective[t.id] ?? ''))!;
    render(<BottomBar {...base} task={ended} dev onAgain={undefined} />);
    expect(screen.queryByRole('button', { name: /再派一次/ })).toBeNull();
  });

  it('draws no empty action box for an ended task with nothing to do on it', () => {
    const ended = view.tasks.find((t) => t.source === 'role' && view.effective[t.id] === 'done')!;
    render(<BottomBar {...base} task={ended} />);
    expect(screen.getByRole('button', { name: /派发任务/ })).toBeTruthy();
    expect(screen.getByRole('group', { name: '任务操作' }).children).toHaveLength(1);
  });

  it('the editor send key shows its shortcut in the platform words', () => {
    const was = window.agenticComplex;
    try {
      const ui = render(<BottomBar {...base} draft={newDraft('role')} />);
      expect(screen.getByRole('button', { name: /立即派发/ }).textContent).toContain('⌘↵');
      ui.unmount();
      window.agenticComplex = { ...createFakeBridge({ surface: 'main', still: true }), platform: 'windows' };
      render(<BottomBar {...base} draft={newDraft('role')} />);
      expect(screen.getByRole('button', { name: /立即派发/ }).textContent).toContain('Ctrl+↵');
    } finally {
      window.agenticComplex = was;
    }
  });
});
