import { cleanup, fireEvent, render, screen, waitFor, within, act } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { TasksBase } from '../../src/data/tasksBase';
import type { Question } from '../../src/domain';
import { APPROVALS, DELIVERIES, NOW, pick, QUESTIONS, TASKS, WIRE_GOALS } from '../../src/mock/fixtures';
import { A3, DLV_T1_V2, Q1, S_C07A, T2, T3 } from '../../src/mock/fixtures/ids';
import { createTasksActions } from '../../src/pages/tasks/actions';
import { Artifacts } from '../../src/pages/tasks/Artifacts';
import { deriveView, emptyLocal, type TasksView } from '../../src/pages/tasks/model';
import { AskPaper } from '../../src/pages/tasks/Papers';
import type { TaskDetailProps } from '../../src/pages/tasks/TaskDetail';
import { fromDelivery, fromGoal } from '../../src/domain';
import { WIRE_DELIVERIES } from '../../src/mock/fixtures/wire/work';
import { useState } from 'react';
import { useDeliveryVisibility } from '../../src/features/delivery';
import { sendReceipt } from '../../src/pages/tasks/deliveryCalls';
import { useReceipts } from '../../src/pages/tasks/live';
import { actionDeps as deps, mountTaskDetail } from './taskDetailMount';

const GOALS = WIRE_GOALS.map((g) => fromGoal(g, TASKS));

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
const OWN = { id: S_C07A, task_id: T2, kind: 'code' as const, own: true, target: 'codex' as const, display_session: null, agent: 'Codex', title: 'companion', state: 'running' as const, since: NOW, cwd: '~/demo-app/app' };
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

  it('a check that timed out with no output still shows its reason', () => {
    const task = { ...pick(TASKS, T2), status: 'failed' as const, verify: { exit_code: null, output_tail: '', reason: 'timeout' } };
    mountTaskDetail(task, base({ tasks: [task], approvals: [], questions: [] }));
    expect(screen.getByText('检查命令超时')).toBeTruthy();
  });

  it('a role task whose result holds only why it ended has no check', () => {
    const task = { ...pick(TASKS, T3), status: 'failed' as const, verify: { exit_code: null, output_tail: null, reason: 'background_work_cancelled' } };
    mountTaskDetail(task, base({ tasks: [task], approvals: [], questions: [] }));
    expect(screen.queryByRole('region', { name: '检查' })).toBeNull();
    expect(screen.queryByText('检查未完成')).toBeNull();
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
  it('撤回到 v1 asks first and only then reverts that file of that version; a first version has no 撤回', async () => {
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

const wire = { ...WIRE_DELIVERIES[0]!, delivery_version: 1, generation: 42, revision: 1,
  state: 'produced' as const, decided_at: null, presented_at: null, viewed_at: null, outcome: 'failed',
  artifacts: [{ ...WIRE_DELIVERIES[0]!.artifacts[0]!, self_checked: true,
    validation: { ok: false, checks: [{ check: 'calculation', ok: false, column: 'net' }] } }] };
const delivery = fromDelivery(wire);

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
});
