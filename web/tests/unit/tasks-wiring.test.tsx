// The tasks page as the user works it: stop, accept and reject, approvals and questions, a new schedule, the live list.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentdResponse } from '../../src/bridge/protocol';
import type { TasksListPage } from '../../src/data/tasksBase';
import { DOUBLE_CLICK_MS } from '../../src/features/approval/ApprovalCard';
import { APPROVALS, NOW, pick, QUESTIONS, WIRE_DELIVERIES, WIRE_INTERACTIONS, WIRE_TASK_ROWS } from '../../src/mock/fixtures';
import { A1, DLV_T1_V2, Q1, S_C07A, T1, T2, T3, T6 } from '../../src/mock/fixtures/ids';
import { WIRE_INTERACTION_APPROVAL } from './interactionApproval';
import { pluginsOn, pluginsReset } from './plugins';
import { installBridge, mountTasksPage, row } from './tasksPageMount';

beforeEach(() => {
  pluginsOn('personal_agent', 'coding_sessions');
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete window.agenticComplex;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  pluginsReset();
});

const V2 = WIRE_DELIVERIES.find((d) => d.delivery_id === DLV_T1_V2)!;
const wireRow = (id: string) => WIRE_TASK_ROWS.find((r) => r.canonical_task_id === id)!;
const refuse = (status: number, code: string): AgentdResponse<unknown> => ({ status, body: { error: code }, error: { code } });
const listed = (tasks: unknown[], next_cursor: string | null = null) => ({ status: 200, body: { tasks, next_cursor } });
const isList = (m: string, p: string) => m === 'GET' && p.startsWith('/agent/tasks?');
const bar = () => screen.findByRole('group', { name: '任务操作' });
const key = async (name: string | RegExp) => within(await bar()).findByRole('button', { name });
/** An older finished task's row, `n` hours before T6's. */
const older = (n: number) => {
  const hex = n.toString(16).padStart(32, '0');
  const t6 = wireRow(T6);
  return { ...t6, canonical_task_id: `job:${hex}`, job_id: hex, run_id: null, run_count: 0, title: `旧任务 ${n}`, created_at: t6.created_at - 3600 * n, updated_at: t6.updated_at - 3600 * n };
};

describe('stopping a task', () => {
  const confirmStop = async () => {
    fireEvent.click(await key('停止任务'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '停止任务' }));
  };

  it('asks first, interrupts the coding session once and stays busy until agentd answers', async () => {
    let land!: (r: AgentdResponse<unknown>) => void;
    const { writes } = installBridge((_, p) => (p.endsWith('/interrupt') ? new Promise((r) => (land = r)) : null));
    mountTasksPage(`&sel=${T2}`);
    fireEvent.click(await key('停止任务'));
    expect(writes()).toEqual([]);
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '停止任务' }));
    await waitFor(() => expect(writes()).toEqual([{ method: 'POST', path: `/sessions/${S_C07A}/interrupt`, body: undefined }]));
    fireEvent.click(await key('停止任务'));
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => land({ status: 200, body: {} }));
    expect(await screen.findByText(/已停止「/)).toBeTruthy();
  });

  it('a job agentd did not cancel is not said to be stopped', async () => {
    installBridge((_, p) => (p.endsWith('/cancel') ? { status: 200, body: { cancelled: false } } : null));
    mountTasksPage(`&sel=${T3}`);
    await confirmStop();
    expect(await screen.findByText(/未能停止该任务/)).toBeTruthy();
    expect(screen.queryByText(/已停止「汇总 10 月开销表/)).toBeNull();
  });
});

describe('deciding a delivery', () => {
  it('opening a delivery writes nothing, and it is accepted at the revision listed', async () => {
    const { writes } = installBridge();
    mountTasksPage(`&sel=${T1}`);
    fireEvent.click(await key(/接受/));
    await waitFor(() => expect(writes()).toEqual([{ method: 'POST', path: `/agent/tasks/${T1}/accept`, body: { expected_revision: V2.revision, generation: V2.generation, delivery_id: DLV_T1_V2 } }]));
  });

  it('驳回 needs a requirement, then sends the rejection and the note she continues from', async () => {
    const { writes } = installBridge();
    mountTasksPage(`&sel=${T1}`);
    fireEvent.click(await key('驳回'));
    const submit = await screen.findByRole('button', { name: '驳回并继续' });
    fireEvent.click(submit);
    expect(writes()).toEqual([]);
    fireEvent.change(screen.getByLabelText(/^补充要求/), { target: { value: '按作者拆一列' } });
    fireEvent.click(submit);
    await waitFor(() => expect(writes()).toEqual([
      { method: 'POST', path: `/agent/tasks/${T1}/reject`, body: { expected_revision: V2.revision, generation: V2.generation, delivery_id: DLV_T1_V2 } },
      { method: 'POST', path: `/agent/jobs/${T1.slice(4)}/resume`, body: { text: '按作者拆一列', use_current_backend: true } },
    ]));
  });

  it.each([['驳回', 'reject'], ['验收', 'accept']])('%s of a coding result is sent to that task', async (name, verdict) => {
    const id = '9c0d1e2f3a4b5c6d';
    const task = { task_id: id, requested_by: null, target: 'codex', cwd: '/w/app', title: '修重连测试', mode: 'workspace_write', state: 'needs_review', verify_cmd: null, session_id: null, created_at: NOW / 1000 - 600, updated_at: NOW / 1000 - 60,
      result: { exit_code: null, output_tail: null, reason: 'no_verify_cmd', delivery_id: 'delivery-c0' } };
    const { writes } = installBridge((m, p) => (m === 'GET' && p === '/tasks' ? { status: 200, body: { tasks: [task] } } : p.startsWith('/tasks/') ? { status: 200, body: { task } } : null));
    mountTasksPage(`&sel=task:${id}`);
    fireEvent.click(await key(name));
    await waitFor(() => expect(writes()).toEqual([{ method: 'POST', path: `/tasks/${id}/${verdict}`, body: undefined }]));
  });

  it('a refusal that lands after another task was picked shows on the task it was sent for', async () => {
    const B = `job:${'b'.repeat(32)}`;
    const delivery = { ...V2, delivery_id: 'delivery-b0', canonical_task_id: B, run_id: 'run-b0' };
    const other = { ...wireRow(T1), canonical_task_id: B, job_id: B.slice(4), title: '整理下周计划', run_id: 'run-b0', conversation_id: null, delivery };
    let land!: (r: AgentdResponse<unknown>) => void;
    installBridge((m, p) => (isList(m, p) ? listed([...WIRE_TASK_ROWS, other]) : p === `/agent/tasks/${T1}/accept` ? new Promise((r) => (land = r)) : null));
    mountTasksPage(`&sel=${T1}`);
    fireEvent.click(await key(/接受/));
    fireEvent.click(row(B)!);
    await screen.findByRole('heading', { name: '整理下周计划' });
    await act(async () => land(refuse(409, 'delivery_already_decided')));
    expect(screen.queryByText('此版本已处理')).toBeNull();
    fireEvent.click(row(T1)!);
    expect(await screen.findByText('此版本已处理')).toBeTruthy();
  });
});

describe('approvals and questions', () => {
  it('a dangerous approval of an external session is sent only after a second, separate click', async () => {
    const { writes } = installBridge();
    mountTasksPage(`&sel=${A1}`);
    const card = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-stub="ApprovalCard"]');
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.click(within(card).getByRole('button', { name: /^批准/ }));
    expect(writes()).toEqual([]);
    await act(() => new Promise((r) => setTimeout(r, DOUBLE_CLICK_MS)));
    fireEvent.click(within(card).getByRole('button', { name: /^确认批准/ }));
    await waitFor(() => expect(writes()).toEqual([{ method: 'POST', path: `/approvals/${A1}/decision`, body: { generation: pick(APPROVALS, A1).generation, decision: 'allow' } }]));
  });

  it.each([
    ['允许', '本对话都允许', '拒绝'],
    ['Allow', 'Allow for this conversation', 'Deny'],
    ['許可', 'この会話では常に許可', '拒否'],
  ])("sends a role approval's verdict as agentd's own label (%s), and says it in the page's words", async (...labels) => {
    const ask = { ...WIRE_INTERACTION_APPROVAL, data: { ...WIRE_INTERACTION_APPROVAL.data!, questions: [{ id: 'decision', question: '?', options: labels.map((label) => ({ label })) }], approval_answers: ['allow', 'allow_session', 'deny'] } };
    for (const [i, label] of labels.entries()) {
      const { writes } = installBridge((m, p) => {
        if (m === 'GET' && p === '/agent/interactions') return { status: 200, body: { requests: [ask] } };
        return m === 'POST' ? { status: 200, body: { ...ask, state: 'answered' } } : null;
      });
      mountTasksPage(`&sel=${T3}`);
      const button = await screen.findByRole('button', { name: i === 2 ? /^拒绝/ : /^批准/ });
      if (i === 1) fireEvent.click(screen.getByRole('checkbox'));
      fireEvent.click(button);
      await waitFor(() => expect(writes()).toMatchObject([{ path: `/agent/interactions/${ask.request_id}/answer`, body: { answers: { decision: [label] } } }]));
      await waitFor(() => expect([...document.querySelectorAll('[data-stub="Toast"]')].at(-1)?.textContent).toBe(i === 2 ? '已拒绝 │ 角色' : '已批准 │ 角色'));
      if (i < 2) cleanup();
    }
  });

  it('a pick on her question can be undone for 5 s, and typed text is sent as the answer', async () => {
    const { writes } = installBridge();
    mountTasksPage(`&sel=${T1}`);
    const pickOne = await screen.findByRole('radio', { name: '包含' });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fireEvent.click(pickOne);
    await act(async () => void vi.advanceTimersByTime(4900));
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    await act(async () => void vi.advanceTimersByTime(10_000));
    expect(writes()).toEqual([]);
    const field = screen.getByRole('textbox', { name: '输入回答' });
    fireEvent.change(field, { target: { value: '只写结论' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    await act(async () => void vi.advanceTimersByTime(5000));
    const q = pick(QUESTIONS, Q1);
    expect(writes()).toEqual([{ method: 'POST', path: `/agent/interactions/${Q1}/answer`, body: { expected_version: q.revision, answers: { [q.questions[0]!.id]: ['只写结论'] } } }]);
  });

  it('↑↓ in the options of her question do not move the task list', async () => {
    installBridge();
    const { router } = mountTasksPage(`&sel=${T1}`);
    const options = await screen.findAllByRole('radio', { name: /包含/ });
    options[0]!.focus();
    fireEvent.keyDown(options[0]!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(options[1]);
    fireEvent.keyDown(options[1]!, { key: 'ArrowUp' });
    fireEvent.keyDown(options[0]!, { key: 'ArrowUp' });
    expect((router.state.location.search as { sel?: string }).sel).toBe(T1);
  });

  it('an answer inside a task keeps that task open: what is typed next goes to it', async () => {
    const { writes } = installBridge();
    const { router } = mountTasksPage(`&sel=${T1}`);
    fireEvent.click(await screen.findByRole('radio', { name: '包含' }));
    act(() => void window.dispatchEvent(new Event('pagehide')));
    await waitFor(() => expect(writes()).toHaveLength(1));
    await screen.findAllByText(/^已回答/, { selector: '[data-stub="Toast"] *' });
    expect((router.state.location.search as { sel?: string }).sel).toBe(T1);
  });

  it('an answer sent as its task is left does not bring that task back', async () => {
    const [q] = WIRE_INTERACTIONS;
    const { writes } = installBridge((m, p) => (m === 'GET' && p === '/agent/interactions' ? { status: 200, body: { requests: [{ ...q, data: { ...q!.data, questions: [{ id: 'scope', question: '写给谁？' }] } }] } } : null));
    const { router } = mountTasksPage(`&sel=${T1}`);
    const field = await screen.findByRole('textbox', { name: '输入回答' });
    fireEvent.change(field, { target: { value: '全组' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    fireEvent.click(row(T2)!);
    await screen.findByText(/^已回答：全组/);
    expect(writes()).toMatchObject([{ path: `/agent/interactions/${Q1}/answer`, body: { answers: { scope: ['全组'] } } }]);
    expect((router.state.location.search as { sel?: string }).sel).toBe(T2);
  });

  it('Enter in the rename dialog of a session saves its new name', async () => {
    const { writes } = installBridge();
    mountTasksPage(`&sel=${T2}`);
    fireEvent.click(await screen.findByRole('button', { name: '会话操作' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '重命名' }));
    const field = within(await screen.findByRole('dialog')).getByRole('textbox');
    fireEvent.change(field, { target: { value: '新名字' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => expect(writes()).toMatchObject([{ method: 'PUT', path: `/sessions/${S_C07A}`, body: { title: '新名字' } }]));
  });

  it('取消请求 on a question no listed task holds dismisses it at its version', async () => {
    const [q] = WIRE_INTERACTIONS;
    const { writes } = installBridge((m, p) => (m === 'GET' && p === '/agent/interactions' ? { status: 200, body: { requests: [{ ...q, run_id: null, data: { ...q!.data, job_id: null } }] } } : null));
    mountTasksPage(`&sel=${Q1}`);
    fireEvent.click(await screen.findByRole('button', { name: '取消请求' }));
    await waitFor(() => expect(writes()).toEqual([{ method: 'POST', path: `/agent/interactions/${Q1}/dismiss`, body: { expected_version: q!.revision } }]));
  });

  it('approvals that could not be read are said to be missing', async () => {
    installBridge((_, p) => (p === '/approvals' ? refuse(503, 'unavailable') : null));
    mountTasksPage();
    expect(await screen.findByText('待处理任务未能完整读取')).toBeTruthy();
  });
});

describe('a new schedule', () => {
  it('a folder added in the editor is granted and is the one the schedule reads', async () => {
    const root = { handle: 'h-root', displayName: '周报' };
    const out = { handle: 'h-out', displayName: '产物' };
    const scope = { scope_id: 'scope-new', roots: [{ path: '/w/周报' }], files: [], output: { path: '/w/产物' }, revoked: false, expires_at: null };
    let added = false;
    const { bridge, writes } = installBridge((m, p) => {
      if (p !== '/agent/scopes') return null;
      if (m === 'POST') added = true;
      return { status: 200, body: m === 'POST' ? scope : { scopes: added ? [scope] : [] } };
    });
    vi.spyOn(bridge.files, 'pickFolder').mockResolvedValueOnce(root).mockResolvedValueOnce(out);
    mountTasksPage('&tab=sched');
    fireEvent.click(await key('新建定时任务'));
    fireEvent.click(await screen.findByRole('button', { name: '添加文件夹' }));
    await waitFor(() => expect(screen.getByLabelText<HTMLSelectElement>('授权资料').selectedOptions[0]!.textContent).toBe('/w/周报'));
    expect(writes()).toEqual([{ method: 'POST', path: '/agent/scopes', body: { roots: [root], output_root: out } }]);
  });
});

describe('the list follows agentd', () => {
  const NOTICE = '「汇总 10 月开销表」失败了';

  it('reads a burst of events once, within a second even while a reply streams', async () => {
    vi.mocked(Date.now).mockRestore();
    vi.useFakeTimers();
    const { calls, emit } = installBridge();
    mountTasksPage();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    const reads = () => calls.filter((c) => isList(c.method, c.path)).length;
    const before = reads();
    act(() => emit('approval'));
    for (let i = 0; i < 10; i += 1) {
      act(() => emit('delivery'));
      await act(() => vi.advanceTimersByTimeAsync(100));
    }
    expect(reads()).toBe(before + 1);
  });

  it('reads again when agentd announces the end of a coding task, not for her own lines', async () => {
    vi.mocked(Date.now).mockRestore();
    vi.useFakeTimers();
    const { calls, emit } = installBridge();
    mountTasksPage();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    const reads = () => calls.filter((c) => isList(c.method, c.path)).length;
    const before = reads();
    act(() => emit('announce', { kind: 'reminder' }));
    await act(() => vi.advanceTimersByTimeAsync(1500));
    expect(reads()).toBe(before);
    act(() => emit('announce', { kind: 'dispatch_review' }));
    await act(() => vi.advanceTimersByTimeAsync(1500));
    expect(reads()).toBe(before + 1);
  });

  it('a reminder leaves 定时 when it goes off', async () => {
    let state = 'armed';
    const due = { id: 'c-1', text: '关台灯', due_at: NOW / 1000 + 60, repeat: null, trigger: null, revision: 1 };
    const { emit } = installBridge((_, p) => (p.startsWith('/commitments?') ? { status: 200, body: { commitments: state === 'armed' ? [{ ...due, state }] : [] } } : null));
    mountTasksPage('&tab=sched');
    await screen.findByText('关台灯');
    state = 'triggered';
    act(() => emit('announce', { kind: 'reminder_due' }));
    await waitFor(() => expect(screen.queryByText('关台灯')).toBeNull());
  });

  it('a running task that fails while another is shown says so; 查看 opens it', async () => {
    let state = 'running';
    const { emit } = installBridge((m, p) => (isList(m, p) ? listed(WIRE_TASK_ROWS.map((r) => (r.canonical_task_id === T3 ? { ...r, state } : r))) : null));
    mountTasksPage(`&tab=run&sel=${T2}`);
    await waitFor(() => expect(row(T3)).not.toBeNull());
    expect(screen.queryByText(NOTICE)).toBeNull();
    state = 'failed';
    act(() => emit('task'));
    const notice = await screen.findByText(NOTICE);
    fireEvent.click(within(notice.closest<HTMLElement>('[role="alert"]')!).getByRole('button', { name: '查看' }));
    await waitFor(() => expect(row(T3)?.getAttribute('aria-pressed')).toBe('true'));
    expect(screen.getByRole('tab', { name: '历史记录' }).getAttribute('aria-selected')).toBe('true');
  });

  it('a row a new task pushes onto the second page stays listed', async () => {
    const last = WIRE_TASK_ROWS.at(-1)!;
    const fresh = { ...last, canonical_task_id: `job:${'e'.repeat(32)}`, job_id: 'e'.repeat(32), run_id: null, title: '新任务' };
    let added = false;
    const { emit } = installBridge((m, p) =>
      !isList(m, p) ? null
      : p.includes('cursor=') ? listed(added ? [last, older(1)] : [older(1)])
      : added ? listed([fresh, ...WIRE_TASK_ROWS.slice(0, -1)], 'c3') : listed(WIRE_TASK_ROWS, 'c2'));
    const { client } = mountTasksPage('&tab=done');
    const titles = () => client.getQueriesData<TasksListPage>({ queryKey: ['tasks-page'] }).flatMap(([, b]) => b?.tasks?.map((t) => t.title) ?? []);
    await waitFor(() => expect(titles()).toContain('旧任务 1'));
    added = true;
    act(() => emit('task'));
    await waitFor(() => expect(titles()).toContain('新任务'), { timeout: 3000 });
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(titles()).toContain(last.title);
  });

  it('a later page that fails says the list is incomplete', async () => {
    installBridge((m, p) => (!isList(m, p) ? null : p.includes('cursor=') ? refuse(500, 'internal') : listed(WIRE_TASK_ROWS, 'c2')));
    mountTasksPage();
    expect(await screen.findByText('任务列表未能完整读取，部分任务未显示')).toBeTruthy();
  });

  it('history: a search lists every hit, and an address opens a task past the first screenful', async () => {
    installBridge((m, p) => (isList(m, p) ? listed([...WIRE_TASK_ROWS, ...Array.from({ length: 25 }, (_, i) => older(i + 1))]) : null));
    mountTasksPage(`&tab=done&sel=${older(25).canonical_task_id}`);
    expect(await screen.findByRole('heading', { name: '旧任务 25' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('搜索历史任务'), { target: { value: '旧任务' } });
    const list = within(screen.getByRole('region', { name: '任务列表' }));
    fireEvent.click(await list.findByRole('button', { name: /加载更多/ }));
    expect(await list.findByText('旧任务 25')).toBeTruthy();
  });

  it('a coding session shows each line it writes, also one announced while the first read is on its way', async () => {
    let land!: (r: AgentdResponse<unknown>) => void;
    const lines = (seq: number, text: string) => ({ status: 200, body: { lines: [{ seq, role: 'agent', text, ts: seq }], next: seq } });
    const { emit } = installBridge((_, p) => (!p.startsWith(`/sessions/${S_C07A}/lines`) ? null : p.includes('after=2') ? lines(3, '测过了') : p.includes('after=1') ? lines(2, '改完了') : new Promise((r) => (land = r))));
    mountTasksPage(`&sel=${T2}`);
    await waitFor(() => expect(land).toBeTruthy());
    act(() => emit('session', { kind: 'line', session_id: S_C07A, seq: 2 }));
    await act(async () => land(lines(1, '读文件')));
    expect(await screen.findByText(/读文件\s+› 改完了/)).toBeTruthy();
    act(() => emit('session', { kind: 'line', session_id: S_C07A, seq: 3 }));
    expect(await screen.findByText(/改完了\s+› 测过了/)).toBeTruthy();
  });
});

describe('deleting a coding session', () => {
  it('asks first: 取消 sends nothing, 删除 deletes it', async () => {
    const { writes } = installBridge();
    mountTasksPage(`&sel=${T2}`);
    const ask = async () => {
      fireEvent.click(await screen.findByRole('button', { name: '会话操作' }));
      await waitFor(() => expect(screen.getByRole('menuitem', { name: '删除' }).getAttribute('aria-disabled')).not.toBe('true'));
      fireEvent.click(screen.getByRole('menuitem', { name: '删除' }));
      return within(screen.getByRole('dialog', { name: /删除会话/ }));
    };
    fireEvent.click((await ask()).getByRole('button', { name: '取消' }));
    expect(writes()).toEqual([]);
    fireEvent.click((await ask()).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(writes()).toEqual([{ method: 'DELETE', path: `/sessions/${S_C07A}`, body: { expected_version: 1 } }]));
  });
});
