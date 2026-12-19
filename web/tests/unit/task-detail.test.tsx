// 任务页右侧详情：审批卡在她停住的那一步里、一次一张、复核、失败原因、版本链和「回到上一版」。
import { cleanup, fireEvent, render, screen, waitFor, within, act } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { TasksBase } from '../../src/data/tasksBase';
import type { Question } from '../../src/domain';
import { APPROVALS, DELIVERIES, GOALS, NOW, pick, QUESTIONS, TASKS } from '../../src/mock/fixtures';
import { A3, DLV_T1_V1, DLV_T1_V2, Q1, S_C07A, T1, T2, T3, T6 } from '../../src/mock/fixtures/ids';
import { createTasksActions } from '../../src/pages/tasks/actions';
import { Artifacts } from '../../src/pages/tasks/Artifacts';
import { BottomBar, type BottomBarProps } from '../../src/pages/tasks/Bottom';
import { deriveView, emptyLocal, type TasksView } from '../../src/pages/tasks/model';
import { AskPaper } from '../../src/pages/tasks/Papers';
import type { TaskDetailProps } from '../../src/pages/tasks/TaskDetail';
import type { TaskDesk } from '../../src/pages/tasks/useTaskDesk';
import { fromDelivery } from '../../src/domain';
import { WIRE_DELIVERIES } from '../../src/mock/fixtures/wire/work';
import { useState } from 'react';
import { useDeliveryVisibility } from '../../src/features/delivery';
import { sendReceipt } from '../../src/pages/tasks/deliveryCalls';
import { useReceipts } from '../../src/pages/tasks/live';
import { actionDeps as deps, mountTaskDetail } from './taskDetailMount';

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
const OWN = { id: S_C07A, task_id: T2, kind: 'code' as const, own: true, target: 'codex' as const, display_session: null, agent: 'Codex', title: 'companion', state: 'running' as const, since: NOW, cwd: '~/Endfield/app' };
/** A role call approval of T3 that may be let through for the rest of the task. */
const ROLE_ASK: Question & { interaction_kind: 'approval' } = { ...pick(QUESTIONS, Q1), id: 'q-role-ask', task_id: T3, conversation_id: null, interaction_kind: 'approval', approval_answers: ['allow', 'allow_session', 'deny'], preview_text: '{"tool": "read_file"}' };

const base = (over: Partial<TasksBase> = {}): TasksBase => ({ tasks: TASKS, deliveries: DELIVERIES, sessions: [OWN], approvals: APPROVALS, questions: QUESTIONS, goals: GOALS, activeRuns: {}, roleMissing: false, ...over });

const view = (over: Partial<TasksBase> = {}): TasksView => deriveView(base(over), emptyLocal());

const mount = (id: string, over: Partial<TasksBase> = {}, props: Partial<TaskDetailProps> = {}) => mountTaskDetail(pick(TASKS, id), base(over), emptyLocal(), props);

describe('task detail: a decision sits in the step she waits on', () => {
  it('a coding session approval is the approval card on paper inside the step: 详情 │ 拒绝 │ 批准 as sm capsules, 会话 ↗ off here', () => {
    const code = mount(T2);
    const card = code.container.querySelector('[data-stub="ApprovalCard"]') as HTMLElement;
    expect(card.closest('[data-s="waiting"], [data-s="in_progress"]')).not.toBeNull();
    expect(card.closest('[data-theme="light"]')).not.toBeNull();
    const bar = within(card.querySelector('[data-stub="DecisionBar"]') as HTMLElement);
    const btns = bar.getAllByRole('button');
    expect(btns.map((b) => b.textContent?.replace(/esc|⏎/g, '').trim())).toEqual(['详情', '拒绝', '批准']);
    for (const b of btns) expect(b.getAttribute('data-size')).toBe('sm');
    fireEvent.click(bar.getByRole('button', { name: /^详情/ }));
    const session = within(card).getByRole('button', { name: '会话 ↗' });
    expect(session.getAttribute('aria-disabled')).toBe('true');
  });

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

  it('a version waiting for review leaves its accept and reject to the foot bar; an open question is answered by its options in the detail', () => {
    const alone = mount(T1, { questions: [] });
    expect(screen.queryByRole('button', { name: '接受 v2' })).toBeNull();
    expect(alone.container.querySelectorAll('[data-variant="primary"], [data-stub="YellowKey"]')).toHaveLength(0);
    cleanup();
    const asked = mount(T1);
    expect(within(asked.container.querySelector('[data-stub="QuestionBox"]') as HTMLElement).getAllByRole('option')).toHaveLength(3);
  });

  it('a failed task leads with its reason in the red band and keeps its steps', () => {
    const { container } = mount(T6);
    const scroll = container.querySelector('[data-detail-scroll]') as HTMLElement;
    expect(scroll.firstElementChild?.getAttribute('role')).toBe('status');
    expect(scroll.firstElementChild?.textContent).toContain('资料授权已撤销');
    expect(container.textContent).not.toContain('/agent/tasks');
  });
});

describe('task detail: notes and messages', () => {
  const bottom = (task: TasksView['tasks'][number], v: TasksView) => {
    const desk = { view: v, actions: createTasksActions(deps(v)), nativeOff: {} } as unknown as TaskDesk;
    const p = { tab: 'run', empty: false, newLabel: '派发任务', onNew: noop, draft: null, problem: null, busy: false, onCancel: noop, onSubmit: noop, task, desk, dev: false, schedule: null, onNote: noop, onAgain: noop, onGoChat: noop, onEdit: noop, onRunNow: noop, onDelete: noop } as unknown as BottomBarProps;
    return render(<BottomBar {...p} />);
  };

  it('a running role job offers no 补充说明, which agentd would refuse as job_not_resumable; a job waiting on her question does', () => {
    const v = view();
    const t3 = pick(v.tasks, T3);
    bottom({ ...t3, status: 'running' }, v);
    expect(screen.queryByRole('button', { name: /补充说明/ })).toBeNull();
    cleanup();
    bottom({ ...t3, status: 'waiting_user' }, v);
    expect(screen.getByRole('button', { name: '补充说明' })).toBeTruthy();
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
    await waitFor(() => expect(bridge.agentd.request).toHaveBeenCalledWith('POST', `/sessions/${S_C07A}/messages`, { text: '先跑测试' }));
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
    await waitFor(() => expect(bridge.agentd.request).toHaveBeenCalledWith('POST', `/sessions/${S_C07A}/messages`, { text: '先跑测试' }));
    fireEvent.change(field, { target: { value: '再看日志' } });
    land({ status: 202, body: {} });
    await new Promise((r) => setTimeout(r, 0));
    expect(field.value).toBe('再看日志');
  });
});

describe('task detail: 在对话轮次里看', () => {
  it("opens the task's own turn in 诊断 › 对话轮次, and the turn list when the task has no run", async () => {
    const v = view();
    const task = v.tasks.find((t) => t.run_id && !v.activeRuns[t.id])!;
    await createTasksActions(deps(v)).onTask(task)({ kind: 'open_timeline' });
    expect(window.location.hash).toBe(`#/diag?${new URLSearchParams({ tab: 'turns', turn: task.run_id! })}`);
    await createTasksActions(deps(v)).onTask({ ...task, run_id: null })({ kind: 'open_timeline' });
    expect(window.location.hash).not.toContain('turn=');
    expect(window.location.hash).toContain('#/diag?tab=turns');
  });
});

describe('task detail: 产物', () => {
  const both = [pick(DELIVERIES, DLV_T1_V1), pick(DELIVERIES, DLV_T1_V2)];

  it('the version chain above the cells names each version and its verdict, and picks the one shown', () => {
    render(<Artifacts deliveries={both} canReveal={false} nativeOff={{}} onOpen={noop} onReveal={noop} onCopy={noop} onRevert={noop} />);
    const chain = screen.getByRole('radiogroup', { name: '版本链' });
    const [v1, v2] = within(chain).getAllByRole('radio');
    expect(v1?.textContent).toBe('v1 已驳回');
    expect(v2?.getAttribute('aria-checked')).toBe('true');
    expect(within(screen.getByRole('group', { name: '产物' })).getAllByRole('button')).toHaveLength(2);
    fireEvent.click(v1!);
    expect(within(screen.getByRole('group', { name: '产物' })).getAllByRole('button')).toHaveLength(1);
  });

  it('撤回到 v1 asks first and only then reverts that file of that version; a first version has no 撤回', async () => {
    const onRevert = vi.fn();
    render(<Artifacts deliveries={both} canReveal={false} nativeOff={{}} onOpen={noop} onReveal={noop} onCopy={noop} onRevert={onRevert} />);
    const files = within(screen.getByRole('group', { name: '产物' }));
    fireEvent.contextMenu(files.getByRole('button', { name: /项目分组明细/ }));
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

  it('a delivery with no files still names its version and verdict, and says it has no files', () => {
    render(<Artifacts deliveries={[{ ...pick(DELIVERIES, DLV_T1_V1), artifacts: [] }]} canReveal={false} nativeOff={{}} onOpen={noop} onReveal={noop} onCopy={noop} onRevert={noop} />);
    const strip = screen.getByRole('region', { name: '产物' });
    expect(strip.textContent).toContain('v1 已驳回');
    expect(strip.textContent).toContain('该版本不包含产物文件');
  });

  it('the name beside the cells goes back to the first unopened file once the pointer leaves another', () => {
    render(<Artifacts deliveries={both} canReveal={false} nativeOff={{}} onOpen={noop} onReveal={noop} onCopy={noop} onRevert={noop} />);
    const named = () => screen.getByRole('region', { name: '产物' }).querySelector('b')?.textContent;
    const first = named();
    const other = within(screen.getByRole('group', { name: '产物' })).getAllByRole('button').find((b) => !b.getAttribute('aria-label')?.startsWith(first ?? '\0'))!;
    fireEvent.pointerEnter(other);
    expect(named()).not.toBe(first);
    fireEvent.pointerLeave(other);
    expect(named()).toBe(first);
    fireEvent.focus(other);
    expect(named()).not.toBe(first);
    fireEvent.blur(other);
    expect(named()).toBe(first);
  });

  it('reverting POSTs /agent/artifacts/revert {run_id, path, expected_version} and names the new version', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const spy = vi.spyOn(bridge.agentd, 'request').mockResolvedValue({ status: 200, body: { version: 3 } } as never);
    window.agenticComplex = bridge;
    const d = deps(view());
    const v2 = pick(DELIVERIES, DLV_T1_V2);
    const file = v2.artifacts.find((a) => a.name === '2026-W44 周报.md')!;
    await createTasksActions(d).revert(v2, file);
    expect(spy).toHaveBeenCalledWith('POST', '/agent/artifacts/revert', { run_id: v2.run_id, path: file.path, expected_version: 2 });
    expect(d.push).toHaveBeenCalledWith('已恢复版本：2026-W44 周报.md 现为 v3，内容与 v1 一致');
    expect(d.reload).toHaveBeenCalled();
  });
});

describe('the viewed receipt watches the delivery itself', () => {
  /** The nodes the 'viewed' receipt asks IntersectionObserver about. */
  const observed = () => {
    const nodes: Element[] = [];
    vi.stubGlobal('IntersectionObserver', class {
      observe(n: Element) {
        nodes.push(n);
      }
      disconnect() {}
    });
    return nodes;
  };

  it('on the task page, a box with layout that holds the 产物', () => {
    const nodes = observed();
    mount(T1);
    expect(nodes).toHaveLength(1);
    const node = nodes[0] as HTMLElement;
    expect(getComputedStyle(node).display).not.toBe('contents');
    expect(within(node).getByRole('group', { name: '产物' })).toBeTruthy();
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
