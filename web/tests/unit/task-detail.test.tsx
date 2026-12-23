import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, renderHook, screen, waitFor, within, act } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { TasksBase } from '../../src/data/tasksBase';
import type { Question, Task } from '../../src/domain';
import { APPROVALS, DELIVERIES, NOW, pick, QUESTIONS, TASKS, WIRE_GOALS } from '../../src/mock/fixtures';
import { A3, DLV_T1_V2, Q1, S_C07A, T1, T2, T3 } from '../../src/mock/fixtures/ids';
import { createTasksActions } from '../../src/pages/tasks/actions';
import { buildCards } from '../../src/pages/tasks/board';
import { Artifacts } from '../../src/pages/tasks/Artifacts';
import { deriveView, emptyLocal, type TasksView } from '../../src/pages/tasks/model';
import { AskPaper, StepQuestion } from '../../src/pages/tasks/Papers';
import type { TaskDetailProps } from '../../src/pages/tasks/TaskDetail';
import { fromDelivery, fromGoal } from '../../src/domain';
import { useState, type ReactNode } from 'react';
import { useJobReason } from '../../src/pages/tasks/useTasksData';
import { useDeliveryVisibility } from '../../src/features/delivery';
import { sendReceipt } from '../../src/pages/tasks/deliveryCalls';
import { useReceipts } from '../../src/pages/tasks/live';
import { actionDeps as deps, FAILED_CHECKS, mountTaskDetail } from './taskDetailMount';

const GOALS = WIRE_GOALS.map(fromGoal);

vi.mock('../../src/pages/tasks/deliveryCalls', async (original) => {
  const real = await original<typeof import('../../src/pages/tasks/deliveryCalls')>();
  return { ...real, sendReceipt: vi.fn(real.sendReceipt) };
});

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const noop = () => {};
const OWN = { id: S_C07A, task_id: T2, kind: 'code' as const, own: true, target: 'codex' as const, display_session: null, agent: 'Codex', title: 'companion', state: 'running' as const, since: NOW, started_at: NOW, cwd: '~/demo-app/app' };
/** A role call approval of T3 that may be let through for the rest of the task. */
const ROLE_ASK: Question & { interaction_kind: 'approval' } = { ...pick(QUESTIONS, Q1), id: 'q-role-ask', task_id: T3, conversation_id: null, interaction_kind: 'approval', approval_answers: ['allow', 'allow_session', 'deny'], preview_text: '{"tool": "read_file"}' };

const base = (over: Partial<TasksBase> = {}): TasksBase => ({ tasks: TASKS, deliveries: DELIVERIES, sessions: [OWN], approvals: APPROVALS, questions: QUESTIONS, goals: GOALS, activeRuns: {}, roleMissing: false, ...over });

const view = (over: Partial<TasksBase> = {}): TasksView => deriveView(base(over), emptyLocal());

const mount = (id: string, over: Partial<TasksBase> = {}, props: Partial<TaskDetailProps> = {}) => mountTaskDetail(pick(TASKS, id), base(over), emptyLocal(), props);

describe('task detail: a decision sits in the step she waits on', () => {
  it('one approval card at a time: the item the address named comes first, counted 2/2', () => {
    const one = mount(T2);
    expect(one.container.querySelectorAll('[data-stub="ApprovalCard"]')).toHaveLength(1);
    cleanup();
    const named = mount(T2, {}, { focus: A3 });
    const card = named.container.querySelector('[data-stub="ApprovalCard"]') as HTMLElement;
    expect(card.textContent).toContain(pick(APPROVALS, A3).cmd);
    expect(card.textContent).toContain('2/2');
  });

  it('a role approval shows the call as agentd previewed it; ⏎ on the card approves, and a dangerous one says to use the mouse', async () => {
    const onDecide = vi.fn(() => Promise.resolve());
    const { container, rerender } = render(<AskPaper item={ROLE_ASK} onDecide={onDecide} />);
    expect(container.querySelector('pre')?.textContent).toBe(ROLE_ASK.preview_text);
    const card = container.querySelector('[data-stub="ApprovalCard"]') as HTMLElement;
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(onDecide).toHaveBeenLastCalledWith('allow', undefined, undefined);
    await act(async () => {});
    rerender(<AskPaper item={{ ...ROLE_ASK, id: 'q-danger', dangerous: true }} onDecide={onDecide} />);
    fireEvent.keyDown(container.querySelector('[data-stub="ApprovalCard"]') as HTMLElement, { key: 'Enter' });
    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert').textContent).toContain('只能用鼠标');
  });
});

describe('task row state', () => {
  it("a role call approval reads 等你批准 on the row, as in the detail; an answered one does not count", () => {
    const card = (questions: Question[]) => buildCards(view({ approvals: [], questions }), NOW).find((c) => c.taskId === T3);
    expect(card([ROLE_ASK])?.stateText).toBe('等你批准');
    const open: Question = { ...pick(QUESTIONS, Q1), id: 'q-open', task_id: T3 };
    expect(card([{ ...ROLE_ASK, resolved: true }, open])?.stateText).toBe('等你回答');
  });
});

describe('task detail: her question', () => {
  it('a question with no options has a field to write the answer and 提交回答', async () => {
    const q = pick(QUESTIONS, Q1);
    const open: Question = { ...q, questions: [{ ...q.questions[0]!, options: [] }] };
    const onAnswer = vi.fn();
    vi.useFakeTimers();
    try {
      render(<StepQuestion question={open} now={NOW} onAnswer={onAnswer} />);
      fireEvent.change(screen.getByRole('textbox'), { target: { value: '用第二份数据' } });
      fireEvent.click(screen.getByRole('button', { name: '提交回答' }));
      expect(onAnswer).not.toHaveBeenCalled();
      // The answer is held for the 5 s undo window, then sent.
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(onAnswer.mock.calls).toEqual([[{ [open.questions[0]!.id]: ['用第二份数据'] }, false]]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('task detail: state and check', () => {
  const tag = (c: HTMLElement) => c.querySelector('[class*="tag"]')?.textContent;

  it('an own coding session that finished its turn is 空闲, as its row says, not 进行中', () => {
    const { container } = mount(T2, { sessions: [{ ...OWN, state: 'idle' }], approvals: [], questions: [] });
    expect(tag(container)).toBe('空闲');
    const when = container.querySelector('[class*="when"]')?.textContent ?? '';
    expect(when).toContain('空闲');
    expect(when).not.toContain('已用');
  });

  it('an archived own coding session has no field to send it a message', () => {
    mount(T2, { sessions: [{ ...OWN, archived: true }], approvals: [], questions: [] });
    expect(screen.queryByLabelText('向智能体会话发送消息')).toBeNull();
  });

  it('a stopped character task that can go on with a note does not say it cannot continue', () => {
    const task = { ...pick(TASKS, T3), status: 'cancelled' as const, job_id: null, target: 'character' as const, task_id: 'ledger-9' };
    const { container } = mountTaskDetail(task, base({ tasks: [task], approvals: [], questions: [] }));
    const line = container.querySelector('[role="status"][data-dim]')?.textContent ?? '';
    expect(line).toContain('已停止');
    expect(line).not.toContain('无法继续执行');
  });

  it('a job stopped by turning 派发任务与定时任务 off says so, not that the Background Service restarted', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const real = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) =>
      (/^\/agent\/jobs\/[a-f0-9]{32}$/.test(path) ? { status: 200, body: { result: { reason: 'plugin_off' } } } : await real(method, path, body)) as never);
    window.agenticComplex = bridge;
    const task = { ...pick(TASKS, T3), status: 'interrupted' as const, job_id: 'a'.repeat(32) };
    const { container } = mountTaskDetail(task, base({ tasks: [task], approvals: [], questions: [] }));
    const line = () => [...container.querySelectorAll('[role="status"][data-dim]')].map((e) => e.textContent).join('');
    await waitFor(() => expect(line()).toContain('关闭「派发任务与定时任务」时已中断'));
    expect(line()).not.toContain('后台服务重启');
  });

  it('a job resumed and interrupted again reads the new reason', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    let reason = 'plugin_off';
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async () => ({ status: 200, body: { result: { reason } } }) as never);
    window.agenticComplex = bridge;
    const client = createQueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const job: Pick<Task, 'job_id' | 'status' | 'updated_at'> = { job_id: 'b'.repeat(32), status: 'interrupted', updated_at: NOW - 60_000 };
    const { result, rerender } = renderHook((task: typeof job) => useJobReason(task), { wrapper, initialProps: job });
    await waitFor(() => expect(result.current).toBe('plugin_off'));
    rerender({ ...job, status: 'running', updated_at: NOW - 30_000 });
    reason = 'process_restarted';
    rerender({ ...job, updated_at: NOW });
    await waitFor(() => expect(result.current).toBe('process_restarted'));
  });

  it('a check that timed out with no output still shows its reason', () => {
    const task = { ...pick(TASKS, T2), status: 'failed' as const, verify: { exit_code: null, output_tail: '', reason: 'timeout' } };
    mountTaskDetail(task, base({ tasks: [task], approvals: [], questions: [] }));
    expect(screen.getByText('检查命令超时')).toBeTruthy();
  });

  it('rejecting a version of a foreground role task, which goes on without a job, offers no kernel switch', () => {
    const own = pick(TASKS, T1);
    mountTaskDetail(own, base({ tasks: [own], approvals: [], questions: [] }), emptyLocal(), { reject: true });
    expect(screen.getByRole('switch')).toBeTruthy();
    cleanup();
    const task = { ...own, job_id: null, target: 'character' as const, task_id: 'ledger-1' };
    mountTaskDetail(task, base({ tasks: [task], approvals: [], questions: [] }), emptyLocal(), { reject: true });
    expect(screen.getByRole('textbox')).toBeTruthy();
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('a role task whose result holds only why it ended has no check', () => {
    const task = { ...pick(TASKS, T3), status: 'failed' as const, verify: { exit_code: null, output_tail: null, reason: 'background_work_cancelled' } };
    mountTaskDetail(task, base({ tasks: [task], approvals: [], questions: [] }));
    expect(screen.queryByRole('region', { name: '检查' })).toBeNull();
    expect(screen.queryByText('检查未完成')).toBeNull();
  });

  it("a coding task's agent, rule and folder are one cut text, so a narrow line wraps before the times, not before the folder", () => {
    const { container } = mount(T2, { approvals: [], questions: [] });
    const cwd = pick(TASKS, T2).cwd!;
    const cut = within(container.querySelector('[class*="where"]') as HTMLElement).getByTitle(new RegExp(`│ ${cwd}$`));
    expect(cut.className).toContain('cut');
    expect(cut.textContent).toBe(`Codex │ 智能体会话${cwd}`);
    expect(cut.querySelector('[class*="rule"]')).not.toBeNull();
  });
});

describe('task detail: notes and messages', () => {
  it('two clicks on 继续 before agentd answers send one note', async () => {
    let land: (r: unknown) => void = () => {};
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const real = bridge.agentd.request.bind(bridge.agentd);
    const spy = vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) =>
      (method === 'POST' ? await new Promise<unknown>((r) => (land = r)) : await real(method, path, body)) as never);
    window.agenticComplex = bridge;
    const task = { ...pick(TASKS, T3), status: 'failed' as const };
    mountTaskDetail(task, base({ tasks: [task], approvals: [], questions: [] }), emptyLocal(), { note: true });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '换一个数据源' } });
    const go = screen.getByRole('button', { name: '继续' });
    fireEvent.click(go);
    fireEvent.click(go);
    await act(async () => land({ status: 202, body: {} }));
    expect(spy.mock.calls.filter(([m]) => m === 'POST')).toHaveLength(1);
  });

  it('a message the coding session refused stays in the field', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const real = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) =>
      (path.endsWith('/messages') ? { status: 409, body: { error: 'busy' }, error: { code: 'busy' } } : await real(method, path, body)) as never);
    window.agenticComplex = bridge;
    mount(T2);
    const field = screen.getByRole('textbox', { name: '向智能体会话发送消息' }) as HTMLInputElement;
    fireEvent.change(field, { target: { value: '先跑测试' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(bridge.agentd.request).toHaveBeenCalledWith('POST', `/sessions/${S_C07A}/messages`, { text: '先跑测试' }, undefined));
    await new Promise((r) => setTimeout(r, 0));
    expect(field.value).toBe('先跑测试');
  });

  it('text typed while a message is being sent stays when the send lands', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const real = bridge.agentd.request.bind(bridge.agentd);
    let land: (r: unknown) => void = () => {};
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) =>
      (path.endsWith('/messages') ? await new Promise<unknown>((r) => (land = r)) : await real(method, path, body)) as never);
    window.agenticComplex = bridge;
    mount(T2);
    const field = screen.getByRole('textbox', { name: '向智能体会话发送消息' }) as HTMLInputElement;
    fireEvent.change(field, { target: { value: '先跑测试' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(bridge.agentd.request).toHaveBeenCalledWith('POST', `/sessions/${S_C07A}/messages`, { text: '先跑测试' }, undefined));
    fireEvent.change(field, { target: { value: '再看日志' } });
    land({ status: 202, body: {} });
    await new Promise((r) => setTimeout(r, 0));
    expect(field.value).toBe('再看日志');
  });
});

describe('task detail: 产物', () => {
  it('恢复至 v1 asks first and only then reverts that file of that version; a first version has no 恢复至', async () => {
    const onRevert = vi.fn();
    render(<Artifacts delivery={pick(DELIVERIES, DLV_T1_V2)} canReveal={false} nativeOff={{}} onOpen={noop} onReveal={noop} onCopy={noop} onRevert={onRevert} />);
    const files = within(screen.getByRole('group', { name: '产物' }));
    fireEvent.contextMenu(files.getByRole('button', { name: /提交统计/ }));
    expect(screen.queryByRole('menuitem', { name: /恢复至/ })).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.contextMenu(files.getByRole('button', { name: /2026-W44 周报/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: '恢复至 v1' }));
    const ask = await screen.findByRole('dialog', { name: /恢复至 v1/ });
    expect(onRevert).not.toHaveBeenCalled();
    fireEvent.click(within(ask).getByRole('button', { name: '恢复版本' }));
    const v2 = pick(DELIVERIES, DLV_T1_V2);
    expect(onRevert).toHaveBeenCalledWith(v2, v2.artifacts.find((a) => a.name === '2026-W44 周报.md'));
  });

  it('while a restore is sent, that file says so and cannot be restored again', async () => {
    let done: () => void = () => {};
    const onRevert = vi.fn(() => new Promise<void>((r) => (done = r)));
    render(<Artifacts delivery={pick(DELIVERIES, DLV_T1_V2)} canReveal={false} nativeOff={{}} onOpen={noop} onReveal={noop} onCopy={noop} onRevert={onRevert} />);
    const cell = within(screen.getByRole('group', { name: '产物' })).getByRole('button', { name: /2026-W44 周报/ });
    fireEvent.contextMenu(cell);
    fireEvent.click(screen.getByRole('menuitem', { name: '恢复至 v1' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: /恢复至 v1/ })).getByRole('button', { name: '恢复版本' }));
    fireEvent.focus(cell);
    expect(screen.getByText(/正在恢复/)).toBeTruthy();
    fireEvent.contextMenu(cell);
    fireEvent.click(screen.getByRole('menuitem', { name: /恢复至 v1/ }));
    expect(screen.queryByRole('dialog', { name: /恢复至 v1/ })).toBeNull();
    expect(onRevert).toHaveBeenCalledTimes(1);
    await act(async () => done());
    expect(screen.queryByText(/正在恢复/)).toBeNull();
  });

  it('reverting POSTs /agent/artifacts/revert {run_id, path, expected_version} and names the new version', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const spy = vi.spyOn(bridge.agentd, 'request').mockResolvedValue({ status: 200, body: { version: 3 } } as never);
    window.agenticComplex = bridge;
    const d = deps(view());
    const v2 = pick(DELIVERIES, DLV_T1_V2);
    const file = v2.artifacts.find((a) => a.name === '2026-W44 周报.md')!;
    await createTasksActions(d).revert(v2, file);
    expect(spy).toHaveBeenCalledWith('POST', '/agent/artifacts/revert', { run_id: v2.run_id, path: file.path, expected_version: 2 }, undefined);
    expect(d.push).toHaveBeenCalledWith('已恢复版本：2026-W44 周报.md 现为 v3，内容与 v1 一致');
    expect(d.reload).toHaveBeenCalled();
  });
});

const delivery = fromDelivery(FAILED_CHECKS);

describe('delivery receipts follow visibility', () => {
  afterEach(() => vi.mocked(sendReceipt).mockReset());

  it('records presentation and viewing only when visible, serializes revisions and deduplicates remount callbacks', async () => {
    let notify: IntersectionObserverCallback=()=>{}; let target: Element;
    vi.stubGlobal('IntersectionObserver',class { constructor(cb:IntersectionObserverCallback){ notify=cb; }
      observe(el:Element){ target=el; } disconnect(){} });
    const visibility=vi.spyOn(document,'visibilityState','get').mockReturnValue('hidden');
    vi.mocked(sendReceipt).mockImplementation(async(d,kind)=>({...d,revision:d.revision+1,
      ...(kind==='presented'?{presented_at:10}:{viewed_at:20})}));
    function Fixture(){ const [d,setD]=useState(delivery); const receipt=useReceipts([d],setD,()=>{});
      const ref=useDeliveryVisibility(d,receipt,'viewed'); return <div ref={ref}>delivery</div>; }
    render(<Fixture/>);
    const intersect=(ratio:number)=>notify([{target,isIntersecting:ratio>0,intersectionRatio:ratio} as IntersectionObserverEntry],{} as IntersectionObserver);
    await act(async()=>intersect(0)); expect(sendReceipt).not.toHaveBeenCalled();
    await act(async()=>intersect(.5)); expect(sendReceipt).not.toHaveBeenCalled();
    visibility.mockReturnValue('visible');
    await act(async()=>document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(()=>expect(sendReceipt).toHaveBeenCalledTimes(2));
    expect(vi.mocked(sendReceipt).mock.calls.map(([d,k])=>[d.revision,k])).toEqual([[1,'presented'],[2,'viewed']]);
    await act(async()=>intersect(1)); expect(sendReceipt).toHaveBeenCalledTimes(2);
  });

  it('forgets a delivery the list no longer holds: a late receipt for it sends nothing', async () => {
    vi.mocked(sendReceipt).mockImplementation(async (d) => ({ ...d, revision: d.revision + 1, presented_at: 10 }));
    const unseen = { ...delivery, presented_at: null, viewed_at: null };
    const { result, rerender } = renderHook(({ list }) => useReceipts(list, () => {}, () => {}), { initialProps: { list: [unseen] } });
    rerender({ list: [] });
    await act(async () => {
      result.current(unseen.id, 'presented');
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(sendReceipt).not.toHaveBeenCalled();
  });
});
