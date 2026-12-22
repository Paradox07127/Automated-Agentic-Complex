import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBridge, type StreamEvent } from '../../src/bridge';
import { AgentdCallError } from '../../src/bridge/agentd';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgentdResponse } from '../../src/bridge/protocol';
import { loadRestOfList, loadTasksList } from '../../src/data/tasksBase';
import { fromLedgerTask, type Task, type WireLedgerTask, type WireTaskRow } from '../../src/domain';
import { dangerRuleText } from '../../src/features/approval';
import { NOW, pick, TASKS, WIRE_DELIVERIES, WIRE_TASK_ROWS } from '../../src/mock/fixtures';
import { DLV_T1_V1, DLV_T1_V2, T1, T6 } from '../../src/mock/fixtures/ids';
import { createChatActions, type ChatDeps } from '../../src/pages/chat/actions';
import { failMessage } from '../../src/pages/tasks/actions';
import { deriveView, emptyLocal } from '../../src/pages/tasks/model';
import { watchTasksFeed } from '../../src/pages/tasks/useTasksData';
import { createTasksActions } from '../../src/pages/tasks/actions';
import { BottomBar, type BottomBarProps } from '../../src/pages/tasks/Bottom';
import type { TaskDesk } from '../../src/pages/tasks/useTaskDesk';
import { actionDeps, mountTaskDetail } from './taskDetailMount';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

interface Call {
  method: string;
  path: string;
  body: unknown;
}

/** Fake bridge as `window.agenticComplex` whose agentd answers `override(path)` when it returns a response, recording every request. */
function install(override: (path: string) => AgentdResponse<unknown> | null = () => null) {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  const real = bridge.agentd.request.bind(bridge.agentd);
  const calls: Call[] = [];
  vi.spyOn(bridge.agentd, 'connection').mockResolvedValue('connected');
  vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
    calls.push({ method, path, body });
    return (override(path) ?? (await real(method, path, body))) as never;
  });
  window.agenticComplex = bridge;
  return { bridge, calls };
}

const ledger = (over: Partial<WireLedgerTask>): WireLedgerTask => ({
  task_id: '9c0d1e2f3a4b5c6d',
  requested_by: null,
  target: 'codex',
  cwd: '/Users/me/Endfield/app',
  title: '修 HostLink 重连测试',
  mode: 'workspace_write',
  state: 'failed',
  verify_cmd: 'swift test --filter HostLinkTests',
  session_id: null,
  created_at: NOW / 1000 - 600,
  updated_at: NOW / 1000 - 60,
  result: null,
  ...over,
});

describe('danger rules', () => {
  it('every danger.py code has a Chinese label; an unknown one gets a generic sentence', () => {
    for (const code of ['sudo', 'pipe_to_shell', 'rm_recursive', 'recursive_permissions', 'disk', 'find_delete', 'git_force_push', 'git_discard', 'sensitive_path', 'unparsable']) {
      const text = dangerRuleText(code);
      expect(text).not.toBe(dangerRuleText('brand_new_rule'));
      expect(text).not.toContain(code);
      expect(text).toMatch(/[一-鿿]/);
    }
    expect(dangerRuleText('brand_new_rule')).toMatch(/[一-鿿]/);
  });
});

describe('error codes in banners and toasts', () => {
  it('a write failing with an unmapped code toasts a sentence, not the code', () => {
    const text = failMessage(new AgentdCallError(500, 'mystery_code', undefined, null, 'mystery_code'));
    expect(text).not.toContain('mystery_code');
    expect(text).toMatch(/[一-鿿]/);
  });
});

describe('coding task verify result', () => {
  it('the detail shows the reason in words, the exit code and the folded output', () => {
    const t = fromLedgerTask(ledger({ result: { exit_code: 2, output_tail: 'error: HostLinkTests failed', reason: null } }));
    const { container } = mountTaskDetail(t);
    const sec = container.querySelector('section[aria-label="检查"]');
    expect(sec?.textContent).toContain('检查没通过');
    expect(sec?.textContent).toContain('退出码 2');
    expect(sec?.textContent).not.toContain('HostLinkTests failed');
  });
});

describe('task reads follow next_cursor', () => {
  it('reads every /agent/tasks page and every /agent/deliveries page', async () => {
    const t6 = WIRE_TASK_ROWS.find((r) => r.canonical_task_id === T6)!;
    const rest = WIRE_TASK_ROWS.filter((r) => r !== t6);
    const t1 = WIRE_TASK_ROWS.find((r) => r.canonical_task_id === T1)!;
    // While v2 reruns, the row carries no delivery: v1 is reachable only through /agent/deliveries.
    const rows: WireTaskRow[] = rest.map((r) => (r === t1 ? { ...r, delivery: null } : r));
    const v1 = WIRE_DELIVERIES.find((d) => d.delivery_id === DLV_T1_V1)!;
    const v2 = WIRE_DELIVERIES.find((d) => d.delivery_id === DLV_T1_V2)!;
    const { calls } = install((path) => {
      if (path === '/agent/tasks?limit=100') return { status: 200, body: { tasks: rows, next_cursor: 'p2' } };
      if (path === '/agent/tasks?limit=100&cursor=p2') return { status: 200, body: { tasks: [t6], next_cursor: null } };
      if (path === '/agent/deliveries?limit=100') return { status: 200, body: { deliveries: [v2], next_cursor: 'd2' } };
      if (path === '/agent/deliveries?limit=100&cursor=d2') return { status: 200, body: { deliveries: [v1], next_cursor: null } };
      return null;
    });
    const base = await loadRestOfList(await loadTasksList(false, { sessions: true, agent: true }), false);
    expect(base.tasks.some((t) => t.id === T6)).toBe(true);
    expect(base.deliveries.filter((d) => d.task_id === T1).map((d) => d.id).sort()).toEqual([DLV_T1_V1, DLV_T1_V2].sort());
    expect(calls.some((c) => c.path === '/agent/deliveries?limit=100&cursor=d2')).toBe(true);
  });

  it('only the row’s current delivery can be a review', () => {
    const t1 = pick(TASKS, T1);
    const old = { ...t1.delivery!, id: 'delivery-old' as never, version: 1, generation: 0, decided_at: null, state: 'viewed' as const };
    const view = deriveView({ tasks: [t1], deliveries: [t1.delivery!, old], sessions: [], approvals: [], questions: [], goals: [], activeRuns: {}, roleMissing: false }, emptyLocal());
    expect(view.pending.filter((p) => p.kind === 'review').map((p) => p.id)).toEqual([`r-${t1.delivery!.id}`]);
  });
});

describe('coding review in the main window', () => {
  const review: Task = { ...fromLedgerTask(ledger({ state: 'needs_review', result: { exit_code: null, output_tail: null, reason: 'no_verify_cmd', delivery_id: 'delivery-9c0d1e2f3a4b5c6d9c0d1e2f3a4b5c6d' } })) };

  it('the foot bar offers 验收 and 驳回, each sent to the ledger task', async () => {
    const { calls } = install((path) => (path.startsWith('/tasks/') ? { status: 200, body: { task: {} } } : null));
    const view = deriveView({ tasks: [review], deliveries: [], sessions: [], approvals: [], questions: [], goals: [], activeRuns: {}, roleMissing: false }, emptyLocal());
    const deps = actionDeps(view);
    const desk = { view, actions: createTasksActions(deps), nativeOff: {}, busy: false } as unknown as TaskDesk;
    const noop = () => {};
    const p: BottomBarProps = { empty: false, newLabel: '派发任务', onNew: noop, draft: null, problem: null, busy: false, onCancel: noop, onSubmit: noop, task: view.tasks[0]!, desk, dev: false, schedule: null, onNote: noop, onAgain: noop, onGoChat: noop, onEdit: noop, onRunNow: noop, runOff: null, runBusy: false, onDelete: noop, reject: false, stopping: false, onReject: noop };
    render(<BottomBar {...p} />);
    fireEvent.click(screen.getByRole('button', { name: '验收' }));
    fireEvent.click(screen.getByRole('button', { name: '驳回' }));
    await vi.waitFor(() => expect(calls.filter((c) => c.method === 'POST')).toEqual([
      { method: 'POST', path: `/tasks/${review.task_id}/accept`, body: undefined },
      { method: 'POST', path: `/tasks/${review.task_id}/reject`, body: undefined },
    ]));
    await vi.waitFor(() => expect(String(deps.push.mock.calls[0]?.[0])).toContain('已验收'));
  });

  it('the stop tip of a task that can be continued after a stop does not say it cannot continue', () => {
    install();
    const running: Task = { ...fromLedgerTask(ledger({ state: 'running' })), target: 'character', job_id: null };
    const view = deriveView({ tasks: [running], deliveries: [], sessions: [], approvals: [], questions: [], goals: [], activeRuns: {}, roleMissing: false }, emptyLocal());
    const desk = { view, actions: createTasksActions(actionDeps(view)), nativeOff: {}, busy: false } as unknown as TaskDesk;
    const noop = () => {};
    const p: BottomBarProps = { empty: false, newLabel: '派发任务', onNew: noop, draft: null, problem: null, busy: false, onCancel: noop, onSubmit: noop, task: view.tasks[0]!, desk, dev: false, schedule: null, onNote: noop, onAgain: noop, onGoChat: noop, onEdit: noop, onRunNow: noop, runOff: null, runBusy: false, onDelete: noop, reject: false, stopping: false, onReject: noop };
    render(<BottomBar {...p} />);
    expect(screen.getByRole('button', { name: '停止任务' })).toBeTruthy();
    const tip = screen.getByRole('tooltip', { hidden: true }).textContent;
    expect(tip).toContain('补充说明并继续');
    expect(tip).not.toContain('无法继续');
  });
});

describe('chat composer look', () => {
  it('send names the window she reads only when look is on, and keeps the line when it may not be read', async () => {
    const { calls } = install();
    const notices: Array<string | null> = [];
    const { fromConversation } = await import('../../src/domain');
    const { WIRE_CONVERSATIONS } = await import('../../src/mock/fixtures');
    const deps: ChatDeps = {
      conv: fromConversation(WIRE_CONVERSATIONS[0]!, NOW),
      character: 'si',
      present: 'si',
      askSwap: async () => true,
      shown: () => WIRE_CONVERSATIONS[0]!.id,
      busy: false,
      setFailed: () => {},
      dropFailed: () => {},
      setSending: () => {},
      setNotice: (n) => void notices.push(n),
      select: () => {},
      editTitle: () => {},
      addReply: () => {},
      settleReply: () => {},
      reload: { list: () => {}, turns: () => {}, tasks: () => {}, present: () => {}, runtime: async () => undefined },
      push: () => {},
      failSend: false,
    };
    const a = createChatActions(deps);
    const window_ = await getBridge().app.lookTarget();
    await a.send('看下这个', { look: true });
    await a.send('随便聊聊', { look: false });
    vi.spyOn(getBridge().app, 'lookTarget').mockRejectedValue({ code: 'blocked', detail: 'blacklisted' });
    expect(await a.send('再看一个', { look: true })).toBe('kept');
    expect(notices.at(-1)).toBe('屏幕识读未完成：前台窗口位于排除名单内');
    vi.spyOn(getBridge().app, 'lookTarget').mockRejectedValue({ code: 'blocked', detail: 'browser_unknown' });
    expect(await a.send('再看一个', { look: true })).toBe('kept');
    expect(notices.at(-1)).toBe('屏幕识读未完成：无法确认该浏览器窗口是否为无痕模式。请在系统设置里允许本应用的「自动化（浏览器）」，再在 Chrome 里重试；Safari 窗口无法确认，请改读其他窗口');
    // Windows reads Chrome and Edge through UI Automation, which asks for no permission.
    Object.assign(window.agenticComplex!, { platform: 'windows' });
    expect(await a.send('再看一个', { look: true })).toBe('kept');
    expect(notices.at(-1)).toBe('屏幕识读未完成：无法确认该浏览器窗口是否为无痕模式。只能确认 Chrome 和 Edge 的窗口：请稍后重试，或改读其他窗口');
    const posts = calls.filter((c) => c.method === 'POST' && c.path.endsWith('/messages')).map((c) => c.body);
    expect(posts).toEqual([
      { text: '看下这个', look: true, look_window: window_ },
      { text: '随便聊聊' },
    ]);
  });
});

describe('tasks page hears feed events', () => {
  it('reloads the rows when a coding dispatch announces its end after the verify command', () => {
    let onEvent: ((e: StreamEvent) => void) | null = null;
    const bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = { ...bridge, feed: { subscribe: (e: (x: StreamEvent) => void) => ((onEvent = e), () => {}) } } as never;
    const onChange = vi.fn();
    watchTasksFeed(() => {}, onChange, () => false, () => {}, () => {});
    onEvent!({ event: 'announce', id: null, data: JSON.stringify({ kind: 'reminder_due', level: 'P2' }) });
    expect(onChange).not.toHaveBeenCalled();
    onEvent!({ event: 'announce', id: null, data: JSON.stringify({ kind: 'dispatch_review', level: 'P2' }) });
    expect(onChange).toHaveBeenLastCalledWith('base');
  });
});
