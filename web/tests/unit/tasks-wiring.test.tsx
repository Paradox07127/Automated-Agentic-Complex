// The tasks page as the user works it: stop, a note to a finished one, approvals and questions, a new schedule, the live list.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentdResponse } from '../../src/bridge/protocol';
import { dropRecordReads } from '../../src/data/accessReset';
import { useChatInput } from '../../src/shell/chatInput';
import { settled } from './settled';
import { APPROVALS, NOW, pick, QUESTIONS, WIRE_INTERACTIONS, WIRE_SESSIONS, WIRE_WORK, work } from '../../src/mock/fixtures';
import { A1, Q1, S_5E10, S_9A41, S_BROKE, S_C07A, S_D0C2, T1, T2, T3, T4, T6, T8 } from '../../src/mock/fixtures/ids';
import { WIRE_WORK_APPROVAL } from './workApproval';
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

const refuse = (status: number, code: string): AgentdResponse<unknown> => ({ status, body: { error: code }, error: { code } });
const listed = (work: unknown[], next_cursor: string | null = null) => ({ status: 200, body: { work, next_cursor } });
const isList = (m: string, p: string) => m === 'GET' && p.startsWith('/work?');
const bar = () => screen.findByRole('group', { name: '任务操作' });
const key = async (name: string | RegExp) => within(await bar()).findByRole('button', { name });
/** An older finished task's row, `n` hours before T6's. */
const older = (n: number) => {
  const t6 = pick(WIRE_WORK, T6);
  return { ...t6, id: n.toString(16).padStart(32, '0'), run_id: null, title: `旧任务 ${n}`, created_at: t6.created_at - 3600 * n, ended_at: t6.ended_at! - 3600 * n };
};
type Router = ReturnType<typeof mountTasksPage>['router'];
const sel = (router: Router) => (router.state.location.search as { sel?: string }).sel;
const toasts = () => [...document.querySelectorAll('[data-stub="Toast"]')].map((t) => t.textContent);

describe('stopping a task', () => {
  const confirmStop = async () => {
    fireEvent.click(await key('停止任务'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '停止任务' }));
  };

  it('asks first, stops the coding session once and stays busy until agentd answers', async () => {
    let land!: (r: AgentdResponse<unknown>) => void;
    const { writes } = installBridge((_, p) => (p.endsWith('/stop') ? new Promise((r) => (land = r)) : null));
    mountTasksPage(`&sel=${T2}`);
    fireEvent.click(await key('停止任务'));
    expect(writes()).toEqual([]);
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '停止任务' }));
    await waitFor(() => expect(writes()).toEqual([{ method: 'POST', path: `/work/${T2}/stop`, body: undefined }]));
    fireEvent.click(await key('停止任务'));
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => land({ status: 202, body: { id: T2, stopped: true } }));
    expect(await screen.findByText(/已停止「/)).toBeTruthy();
  });

  it.each([['a background job', T3], ['a chat’s task', 'character-run-1'], ['a coding session', T2], ['a dispatch not begun', T8]])('%s stops through the one route', async (_, id) => {
    const { writes } = installBridge((m, p) => (isList(m, p) ? listed([...WIRE_WORK, work({ id: 'character-run-1', title: '存成表格', state: 'running', run_id: 'run-1', created_at: NOW / 1000 })])
      : p.endsWith('/stop') ? { status: 202, body: { id, stopped: true } } : null));
    mountTasksPage(`&sel=${id}`);
    await confirmStop();
    await waitFor(() => expect(writes().map((w) => w.path)).toEqual([`/work/${id}/stop`]));
    await waitFor(() => expect(row(id)?.textContent).toContain('已停止'));
  });

  it('work that had ended already is not said to be stopped', async () => {
    installBridge((_, p) => (p.endsWith('/stop') ? { status: 202, body: { id: T3, stopped: false } } : null));
    mountTasksPage(`&sel=${T3}`);
    await confirmStop();
    expect(await screen.findByText(/该任务已结束，无需停止/)).toBeTruthy();
    expect(screen.queryByText(/已停止「汇总 10 月开销表/)).toBeNull();
  });
});

describe('with 派发任务与定时任务 off', () => {
  const own = (state: 'running' | 'done') => listed([work({ id: S_C07A, session_id: S_C07A, title: '自己开的会话', engine: 'codex', folder: '/w', created_at: NOW / 1000 - 60, state, ended_at: state === 'done' ? NOW / 1000 - 5 : null })]);

  it('a session the user began is listed and stops', async () => {
    pluginsReset();
    pluginsOn('coding_sessions');
    const { writes } = installBridge((m, p) => (isList(m, p) ? own('running') : p.endsWith('/stop') ? { status: 202, body: { id: S_C07A, stopped: true } } : null));
    mountTasksPage(`&sel=${S_C07A}`);
    await waitFor(() => expect(row(S_C07A)?.textContent).toContain('自己开的会话'));
    fireEvent.click(await key('停止任务'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '停止任务' }));
    await waitFor(() => expect(writes().map((w) => w.path)).toEqual([`/work/${S_C07A}/stop`]));
  });

  it('and takes a word once it is done', async () => {
    pluginsReset();
    pluginsOn('coding_sessions');
    const { writes } = installBridge((m, p) => (isList(m, p) ? own('done') : p.endsWith('/send') ? { status: 202, body: { id: S_C07A, sent: 'resumed' } } : null));
    mountTasksPage(`&sel=${S_C07A}`);
    fireEvent.change(await screen.findByLabelText('向智能体会话发送消息'), { target: { value: '再测一次' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(writes()).toMatchObject([{ path: `/work/${S_C07A}/send`, body: { text: '再测一次' } }]));
  });

  it('shows no old task a note was being written to, and its words wait until it is on again', async () => {
    let on = true;
    const { calls, emit } = installBridge((m, p) => (isList(m, p) && !on ? own('done') : null));
    mountTasksPage(`&sel=${T4}`);
    fireEvent.click(await key('补充说明并继续'));
    fireEvent.change(await screen.findByLabelText(/^补充要求/), { target: { value: '按作者拆一列' } });
    const turn = (to: boolean) => act(async () => (on = to, pluginsReset(), pluginsOn(...(to ? ['personal_agent', 'coding_sessions'] as const : ['coding_sessions'] as const))));
    await turn(false);
    await waitFor(() => expect(screen.queryByLabelText(/^补充要求/)).toBeNull());
    expect(screen.queryByRole('group', { name: '产物' })).toBeNull();
    const before = calls.length;
    act(() => emit('work', { id: T4 }));
    await waitFor(() => expect(calls.slice(before).some((c) => isList(c.method, c.path))).toBe(true));
    expect(calls.slice(before).filter((c) => c.path.includes(T4))).toEqual([]);
    await turn(true);
    const note = await screen.findByLabelText<HTMLTextAreaElement>(/^补充要求/);
    expect(note.value).toBe('按作者拆一列');
    fireEvent.change(note, { target: { value: '' } });
  });
});

describe('a word to a task', () => {
  const write = async (text: string) => {
    fireEvent.change(await screen.findByLabelText(/^补充要求/), { target: { value: text } });
    fireEvent.click(screen.getByRole('button', { name: '继续' }));
  };
  const send = async (text: string) => {
    fireEvent.click(await key('补充说明并继续'));
    await write(text);
  };

  it('to a finished one: it is in 已完成 with its files, waits for nothing, and goes on with the note', async () => {
    const { writes } = installBridge();
    mountTasksPage(`&sel=${T4}`);
    expect(await screen.findByRole('group', { name: '产物' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /历史/ }).getAttribute('aria-selected')).toBe('true');
    expect(within(await bar()).queryByRole('button', { name: /接受|驳回|验收/ })).toBeNull();
    expect(writes()).toEqual([]);
    await send('按作者拆一列');
    await waitFor(() => expect(writes()).toEqual([{ method: 'POST', path: `/work/${T4}/send`, body: { text: '按作者拆一列' } }]));
  });

  it('to one under way goes with F, and answers no approval', async () => {
    const { writes } = installBridge();
    mountTasksPage(`&sel=${T3}`);
    await screen.findByRole('heading', { name: '汇总 10 月开销表' });
    fireEvent.keyDown(document, { key: 'F', shiftKey: true });
    expect(screen.queryByLabelText(/^补充要求/)).toBeNull();
    fireEvent.keyDown(document, { key: 'f' });
    await write('金额保留两位小数');
    await waitFor(() => expect(writes()).toEqual([{ method: 'POST', path: `/work/${T3}/send`, body: { text: '金额保留两位小数' } }]));
  });

  it.each(['done', 'stopped'] as const)('to an agent’s that is %s takes the same route', async (state) => {
    const id = '9c0d1e2f3a4b5c6d';
    const { writes } = installBridge((m, p) => (isList(m, p) ? listed([work({ id, title: '修重连测试', engine: 'codex', session_id: S_C07A, state, created_at: NOW / 1000 - 600, ended_at: NOW / 1000 - 60 })])
      : p.endsWith('/send') ? { status: 202, body: { id, sent: 'resumed' } } : null));
    mountTasksPage(`&sel=${id}`);
    await send('再补一条测试');
    await waitFor(() => expect(writes()).toEqual([{ method: 'POST', path: `/work/${id}/send`, body: { text: '再补一条测试' } }]));
  });

  it('a chat’s task goes on as a new piece of work, and the page follows it there', async () => {
    const chat = work({ id: 'character-run-1', title: '存成表格', state: 'stopped', reason: 'user_cancelled_task', run_id: 'run-1', created_at: NOW / 1000 - 600, ended_at: NOW / 1000 - 60 });
    const next = work({ id: 'f'.repeat(32), title: '存成表格', state: 'running', run_id: 'bg-1', created_at: NOW / 1000 });
    let rows = [chat];
    installBridge((m, p) => (isList(m, p) ? listed(rows) : p === `/work/${chat.id}/send` ? ((rows = [next]), { status: 202, body: { id: next.id, sent: 'resumed' } }) : null));
    const { router } = mountTasksPage(`&tab=done&sel=${chat.id}`);
    await send('再加一列合计');
    await waitFor(() => expect(sel(router)).toBe(next.id));
    await waitFor(() => expect(row(next.id)?.getAttribute('aria-pressed')).toBe('true'));
    expect(screen.getByRole('tab', { name: /^进行中/ }).getAttribute('aria-selected')).toBe('true');
  });

  it('the old id leaving the list before the answer moves neither the page nor the words', async () => {
    const chat = work({ id: 'character-run-1', title: '存成表格', state: 'done', run_id: 'run-1', created_at: NOW / 1000 - 600, ended_at: NOW / 1000 - 60 });
    const next = work({ id: 'f'.repeat(32), title: '存成表格', state: 'running', run_id: 'bg-1', created_at: NOW / 1000 });
    let rows = [chat, pick(WIRE_WORK, T4)];
    let answer!: () => void;
    const { emit } = installBridge((m, p) => (isList(m, p) ? listed(rows)
      : p === `/work/${chat.id}/send` ? new Promise((r) => (answer = () => r({ status: 202, body: { id: next.id, sent: 'resumed' } }))) : null));
    const { router } = mountTasksPage('&tab=done');
    await send('再加一列合计');
    rows = [next, pick(WIRE_WORK, T4)];
    act(() => emit('work', { id: chat.id, state: null, run_id: null, conversation_id: null }));
    await waitFor(() => expect(row(chat.id)).toBeNull());
    expect(screen.getByLabelText<HTMLTextAreaElement>(/^补充要求/).value).toBe('再加一列合计');
    await act(async () => answer());
    await waitFor(() => expect(sel(router)).toBe(next.id));
    expect(screen.queryByLabelText(/^补充要求/)).toBeNull();
  });

  it('to one another window has gone on with keeps the words once the list is read without it', async () => {
    const chat = work({ id: 'character-run-1', title: '存成表格', state: 'done', run_id: 'run-1', created_at: NOW / 1000 - 600, ended_at: NOW / 1000 - 60 });
    let rows = [chat, pick(WIRE_WORK, T4)];
    installBridge((m, p) => (isList(m, p) ? listed(rows) : p.endsWith('/send') ? ((rows = rows.slice(1)), refuse(404, 'unknown_work')) : null));
    mountTasksPage(`&sel=${chat.id}`);
    await send('再加一列合计');
    await waitFor(() => expect(toasts().at(-1)).toMatch(/另一个窗口/));
    await waitFor(() => expect(row(chat.id)).toBeNull());
    expect(screen.getByLabelText<HTMLTextAreaElement>(/^补充要求/).value).toBe('再加一列合计');
    expect(screen.getByRole('heading', { name: '存成表格' })).toBeTruthy();
  });

  it('keeps what is typed when the list becomes empty', async () => {
    let rows = [pick(WIRE_WORK, T4)];
    const { emit } = installBridge((m, p) => (isList(m, p) ? listed(rows) : null));
    mountTasksPage(`&tab=done&sel=${T4}`);
    fireEvent.click(await key('补充说明并继续'));
    fireEvent.change(await screen.findByLabelText(/^补充要求/), { target: { value: '再加一列合计' } });
    rows = [];
    act(() => emit('work', { id: T4, state: null, run_id: null, conversation_id: null }));
    await waitFor(() => expect(row(T4)).toBeNull());
    expect(screen.getByLabelText<HTMLTextAreaElement>(/^补充要求/).value).toBe('再加一列合计');
  });

  it.each([['named', `&sel=${T3}`], ['the first row', '&tab=run']])('stays while the work ends (%s)', async (_, search) => {
    const t3 = pick(WIRE_WORK, T3);
    let rows = [t3, pick(WIRE_WORK, T4)];
    const { emit } = installBridge((m, p) => (isList(m, p) ? listed(rows) : m === 'GET' && p === '/approvals' ? { status: 200, body: { approvals: [] } }
      : m === 'GET' && p === '/agent/interactions' ? { status: 200, body: { requests: [] } } : null));
    mountTasksPage(search);
    await screen.findByRole('heading', { name: t3.title });
    fireEvent.keyDown(document, { key: 'f' });
    fireEvent.change(await screen.findByLabelText(/^补充要求/), { target: { value: '金额保留两位小数' } });
    rows = [{ ...t3, state: 'done', ended_at: NOW / 1000 }, pick(WIRE_WORK, T4)];
    act(() => emit('work', { id: T3, state: 'done', run_id: t3.run_id, conversation_id: null }));
    await waitFor(() => expect(screen.getByRole('tab', { name: /历史/ }).getAttribute('aria-selected')).toBe('true'));
    expect(screen.getByLabelText<HTMLTextAreaElement>(/^补充要求/).value).toBe('金额保留两位小数');
  });

  it('stays while its approval is decided', async () => {
    installBridge((m, p) => (m === 'GET' && p === '/approvals' ? { status: 200, body: { approvals: [WIRE_WORK_APPROVAL] } } : null));
    mountTasksPage(`&sel=${T3}`);
    const deny = await screen.findByRole('button', { name: /^拒绝/ });
    fireEvent.keyDown(document, { key: 'f' });
    fireEvent.change(await screen.findByLabelText(/^补充要求/), { target: { value: '金额保留两位小数' } });
    fireEvent.click(deny);
    await waitFor(() => expect(toasts().at(-1)).toMatch(/^已拒绝/));
    await settled();
    expect(screen.getByLabelText<HTMLTextAreaElement>(/^补充要求/).value).toBe('金额保留两位小数');
  });

  it.each([['the user’s own', S_C07A], ['a dispatched one', '9c0d1e2f3a4b5c6d']])('to a session stays when its turn ends (%s)', async (_, id) => {
    const session = pick(WIRE_SESSIONS.map((s) => ({ ...s, id: s.session_id })), S_C07A);
    const running = work({ id, title: '修断线', engine: 'codex', session_id: S_C07A, state: 'running', created_at: NOW / 1000 - 600, started_at: NOW / 1000 - 600 });
    let rows = [running, pick(WIRE_WORK, T3)];
    const { emit } = installBridge((m, p) => (isList(m, p) ? listed(rows) : m === 'GET' && p === '/sessions' ? { status: 200, body: { sessions: [session] } }
      : m === 'GET' && p === '/approvals' ? { status: 200, body: { approvals: [] } } : m === 'GET' && p === '/agent/interactions' ? { status: 200, body: { requests: [] } } : null));
    mountTasksPage(`&tab=run&sel=${id}`);
    const field = () => screen.getByLabelText<HTMLInputElement>('向智能体会话发送消息');
    await screen.findByRole('heading', { name: '修断线' });
    fireEvent.change(field(), { target: { value: '再补一条测试' } });
    rows = [{ ...running, state: 'done', ended_at: NOW / 1000 }, pick(WIRE_WORK, T3)];
    act(() => emit('work', { id, state: 'done', run_id: null, conversation_id: null }));
    await waitFor(() => expect(screen.getByRole('tab', { name: /历史/ }).getAttribute('aria-selected')).toBe('true'));
    // The user's own session takes the next word in the same field; a dispatched one goes on with a note.
    expect((id === S_C07A ? field() : await screen.findByLabelText<HTMLTextAreaElement>(/^补充要求/)).value).toBe('再补一条测试');
  });

  it('waits in its note while another tab or another page is shown, until it is sent', async () => {
    const { writes } = installBridge();
    mountTasksPage(`&sel=${T4}`);
    fireEvent.click(await key('补充说明并继续'));
    fireEvent.change(await screen.findByLabelText(/^补充要求/), { target: { value: '按作者拆一列' } });
    fireEvent.click(screen.getByRole('tab', { name: /^进行中/ }));
    await waitFor(() => expect(screen.queryByLabelText(/^补充要求/)).toBeNull());
    cleanup();
    mountTasksPage(`&sel=${T4}`);
    expect((await screen.findByLabelText<HTMLTextAreaElement>(/^补充要求/)).value).toBe('按作者拆一列');
    fireEvent.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    cleanup();
    mountTasksPage(`&sel=${T4}`);
    await key('补充说明并继续');
    expect(screen.queryByLabelText(/^补充要求/)).toBeNull();
  });

  it('to an agent’s whose session was deleted is not offered', async () => {
    const id = '9c0d1e2f3a4b5c6d';
    installBridge((m, p) => (isList(m, p) ? listed([work({ id, title: '修断线', engine: 'codex', session_id: 'own:gone', state: 'done', conversation_id: 'c1', created_at: NOW / 1000 - 600, ended_at: NOW / 1000 - 60 })]) : null));
    mountTasksPage(`&sel=${id}`);
    await screen.findByRole('heading', { name: '修断线' });
    await key('在对话中打开');
    expect(screen.queryByRole('button', { name: '补充说明并继续' })).toBeNull();
  });

  it.each([
    ['plugin_off', /已关闭.*「功能」/],
    ['scope_revoked', /授权已撤销/],
    ['checkpoint_missing', /断点进度/],
    ['already_answered', /已经回答过/],
    ['job_not_resumable', /另一个窗口/],
    ['archived', /取消归档/],
    ['not_started', /批准卡/],
    ['character_busy', /稍后再发/],
    ['session_busy', /等待结束后发送/],
    ['session_unknown', /已删除/],
  ])('refused with %s says why, keeps what was typed and reads the list again', async (code, words) => {
    const { calls } = installBridge((_, p) => (p.endsWith('/send') ? refuse(409, code) : null));
    mountTasksPage(`&sel=${T4}`);
    fireEvent.click(await key('补充说明并继续'));
    const reads = calls.filter((c) => isList(c.method, c.path)).length;
    await write('再来一次');
    await waitFor(() => expect(toasts().at(-1)).toMatch(words));
    expect(screen.getByLabelText<HTMLTextAreaElement>(/^补充要求/).value).toBe('再来一次');
    await waitFor(() => expect(calls.filter((c) => isList(c.method, c.path)).length).toBeGreaterThan(reads));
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
    await settled();
    fireEvent.click(within(card).getByRole('button', { name: /^确认批准/ }));
    await waitFor(() => expect(writes()).toEqual([{ method: 'POST', path: `/approvals/${A1}/decision`, body: { generation: pick(APPROVALS, A1).generation, decision: 'allow' } }]));
  });

  it("decides an approval of her job on the job's page, and says it in the page's words", async () => {
    const { writes } = installBridge((m, p) => (m === 'GET' && p === '/approvals' ? { status: 200, body: { approvals: [WIRE_WORK_APPROVAL] } } : null));
    mountTasksPage(`&sel=${T3}`);
    const deny = await screen.findByRole('button', { name: /^拒绝/ });
    await settled();
    fireEvent.click(deny);
    await waitFor(() => expect(writes()).toEqual([{ method: 'POST', path: `/approvals/${WIRE_WORK_APPROVAL.request_id}/decision`, body: { generation: WIRE_WORK_APPROVAL.generation, decision: 'deny' } }]));
    await waitFor(() => expect(toasts().at(-1)).toBe('已拒绝 │ 角色'));
  });

  it('files already made scroll with the card, so they never cover its keys', async () => {
    const files = pick(WIRE_WORK, T4).files;
    installBridge((m, p) => (m === 'GET' && p === '/approvals' ? { status: 200, body: { approvals: [WIRE_WORK_APPROVAL] } } : isList(m, p) ? listed([{ ...pick(WIRE_WORK, T3), files }]) : null));
    mountTasksPage(`&sel=${T3}`);
    const deny = await screen.findByRole('button', { name: /^拒绝/ });
    const steps = screen.getByRole('list', { name: '步骤' });
    expect(steps.contains(deny)).toBe(true);
    expect(steps.parentElement!.contains(screen.getByRole('group', { name: '产物' }))).toBe(true);
  });

  it('text typed under her question is sent as the answer', async () => {
    const { writes } = installBridge();
    mountTasksPage(`&sel=${T1}`);
    const field = await screen.findByRole('textbox', { name: '输入回答' });
    fireEvent.change(field, { target: { value: '只写结论' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    const q = pick(QUESTIONS, Q1);
    await waitFor(() => expect(writes()).toEqual([{ method: 'POST', path: `/agent/interactions/${Q1}/answer`, body: { expected_version: q.revision, answers: { [q.questions[0]!.id]: ['只写结论'] } } }]));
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
    expect(sel(router)).toBe(T1);
  });

  it('an answer inside a task keeps that task open: what is typed next goes to it', async () => {
    const { writes } = installBridge();
    const { router } = mountTasksPage(`&sel=${T1}`);
    fireEvent.click(await screen.findByRole('radio', { name: '包含' }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    await screen.findAllByText(/^已回答/, { selector: '[data-stub="Toast"] *' });
    expect(sel(router)).toBe(T1);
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
    expect(sel(router)).toBe(T2);
  });

  it.each([
    ['approval', A1, '/approvals/', async (): Promise<void> => {
      fireEvent.click(await screen.findByRole('button', { name: /^批准/ }));
      await settled();
      fireEvent.click(screen.getByRole('button', { name: /^确认批准/ }));
    }, /^已批准/],
    ['question', Q1, '/agent/interactions/', async (): Promise<void> => void fireEvent.click(await screen.findByRole('button', { name: '取消请求' })), /已取消/],
  ] as const)('one decided (%s) leaves the user where they went meanwhile', async (_, id, path, decide, said) => {
    let release = () => {};
    const [q] = WIRE_INTERACTIONS;
    const open = WIRE_WORK.filter((w) => w.ended_at === null);
    const { writes } = installBridge((m, p) => (isList(m, p) ? listed(open) : m === 'POST' && p.startsWith(path) ? new Promise((done) => (release = () => done({ status: 200, body: {} })))
      : m === 'GET' && p === '/agent/interactions' ? { status: 200, body: { requests: [{ ...q, run_id: 'run-gone', data: { ...q!.data, job_id: null } }] } } : null));
    const tab = () => screen.getByRole('tab', { selected: true }).textContent;
    for (const [go, arrived] of [
      [() => fireEvent.click(row(T2)!), (r: Router) => expect(sel(r)).toBe(T2)],
      // Nothing ended: nothing is selected there.
      [() => fireEvent.click(screen.getByRole('tab', { name: /^历史/ })), () => expect(tab()).toMatch(/^历史/)],
    ] as [() => void, (r: Router) => void][]) {
      const before = writes().length;
      const { router } = mountTasksPage(`&sel=${id}`);
      await decide();
      await waitFor(() => expect(writes()).toHaveLength(before + 1));
      go();
      await waitFor(() => arrived(router));
      await settled();
      release();
      await waitFor(() => expect(toasts().at(-1)).toMatch(said));
      await settled();
      arrived(router);
      cleanup();
    }
  });

  it('a decision whose row leaves the list before its answer comes still opens the next row', async () => {
    let release = () => {};
    let decided = false;
    const { emit } = installBridge((m, p) => (m === 'GET' && p === '/approvals' && decided ? { status: 200, body: { approvals: [] } }
      : m === 'POST' && p.startsWith('/approvals/') ? new Promise((done) => (release = () => done({ status: 200, body: {} }))) : null));
    const { router } = mountTasksPage(`&sel=${A1}`);
    fireEvent.click(await screen.findByRole('button', { name: /^拒绝/ }));
    await settled();
    decided = true;
    act(() => emit('approval'));
    await waitFor(() => expect(row(A1)).toBeNull());
    release();
    await waitFor(() => expect(row(sel(router)!)).not.toBeNull());
  });

  it('a decision heard after the page is left does not open the page again', async () => {
    let release = () => {};
    const { writes } = installBridge((m, p) => (isList(m, p) ? listed([]) : m === 'GET' && p === '/agent/interactions' ? { status: 200, body: { requests: [] } }
      : m === 'POST' && p.startsWith('/approvals/') ? new Promise((done) => (release = () => done({ status: 200, body: {} }))) : null));
    const { router } = mountTasksPage();
    fireEvent.click((await screen.findAllByRole('button', { name: /^拒绝/ }))[0]!);
    await waitFor(() => expect(writes()).toHaveLength(1));
    await act(() => router.navigate({ to: '/' }));
    release();
    await waitFor(() => expect(toasts().at(-1)).toMatch(/^已拒绝/));
    await settled();
    expect(router.state.location.pathname).toBe('/');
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
    const { writes } = installBridge((m, p) => (m === 'GET' && p === '/agent/interactions' ? { status: 200, body: { requests: [{ ...q, run_id: 'run-gone', data: { ...q!.data, job_id: null } }] } } : null));
    mountTasksPage(`&sel=${Q1}`);
    fireEvent.click(await screen.findByRole('button', { name: '取消请求' }));
    await waitFor(() => expect(writes()).toEqual([{ method: 'POST', path: `/agent/interactions/${Q1}/dismiss`, body: { expected_version: q!.revision } }]));
  });

  it('while approvals are still being read the page does not say there is nothing', async () => {
    const { calls } = installBridge((m, p) => (isList(m, p) ? listed([]) : p === '/approvals' ? new Promise(() => {}) : null));
    mountTasksPage('&tab=run');
    await waitFor(() => expect(calls.some((c) => c.path === '/approvals')).toBe(true));
    await settled();
    expect(screen.queryByText('没有进行中的任务')).toBeNull();
    expect(document.querySelector('[data-g="listBody"]')).not.toBeNull();
  });

  it('approvals that could not be read are said to be missing', async () => {
    installBridge((_, p) => (p === '/approvals' ? refuse(503, 'unavailable') : null));
    mountTasksPage();
    expect(await screen.findByText(/^读取待处理任务失败/)).toBeTruthy();
  });
});

describe('a new schedule', () => {
  const root = { handle: 'h-root', displayName: '周报' };
  const out = { handle: 'h-out', displayName: '产物' };
  const scope = { scope_id: 'scope-new', roots: [{ path: '/w/周报' }], files: [], output: { path: '/w/产物' }, revoked: false };

  it('a late grant stays available but is not selected in another draft', async () => {
    let grant: (() => void) | undefined;
    const { bridge } = installBridge((m, p) => p !== '/agent/scopes' ? null : m === 'POST'
      ? new Promise((resolve) => (grant = () => resolve({ status: 201, body: scope })))
      : { status: 200, body: { scopes: grant ? [scope] : [] } });
    vi.spyOn(bridge.files, 'pickFolder').mockResolvedValueOnce(root).mockResolvedValueOnce(out);
    mountTasksPage('&tab=sched');
    fireEvent.click(await key('新建定时任务'));
    fireEvent.click(await screen.findByRole('button', { name: '添加文件夹' }));
    await waitFor(() => expect(grant).toBeTruthy());
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(await key('新建定时任务'));
    await act(async () => grant!());
    await screen.findByRole('option', { name: '/w/周报' });
    expect(screen.getByLabelText<HTMLSelectElement>('授权资料').value).toBe('');
  });

  it('a newly granted folder stays selected even when an earlier read returns without it', async () => {
    let added = false;
    let first!: () => void;
    const { bridge, writes } = installBridge((m, p) => {
      if (p !== '/agent/scopes') return null;
      if (m === 'POST') added = true;
      if (!added) return new Promise((r) => (first = () => r({ status: 200, body: { scopes: [] } })));
      return { status: 200, body: m === 'POST' ? scope : { scopes: [scope] } };
    });
    vi.spyOn(bridge.files, 'pickFolder').mockResolvedValueOnce(root).mockResolvedValueOnce(out);
    mountTasksPage('&tab=sched');
    fireEvent.click(await key('新建定时任务'));
    fireEvent.click(await screen.findByRole('button', { name: '添加文件夹' }));
    await waitFor(() => expect(added).toBe(true));
    await act(async () => first());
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
      act(() => emit('work'));
      await act(() => vi.advanceTimersByTimeAsync(100));
    }
    expect(reads()).toBe(before + 1);
  });

  it('reads again when the feed is back after a loss', async () => {
    vi.mocked(Date.now).mockRestore();
    vi.useFakeTimers();
    const { calls, lose } = installBridge();
    mountTasksPage();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    const reads = () => calls.filter((c) => c.method === 'GET').map((c) => c.path).slice(before);
    const before = calls.length;
    act(() => lose());
    await act(() => vi.advanceTimersByTimeAsync(1500));
    expect(reads()).toEqual(expect.arrayContaining(['/work?limit=100', '/approvals', '/agent/interactions', '/timed']));
    act(() => pluginsOn('coding_sessions'));
    await act(() => vi.advanceTimersByTimeAsync(500));
    calls.length = 0;
    act(() => lose());
    await act(() => vi.advanceTimersByTimeAsync(1500));
    for (const path of ['/approvals', '/agent/interactions']) expect(calls.some((c) => c.path === path)).toBe(true);
  });

  it('a reminder leaves 定时 when it goes off', async () => {
    let state = 'on';
    const due = { id: 'c-1', does: 'tell', text: '关台灯', at: NOW / 1000 + 60, clock: null, days: null, event: null, revision: 1 };
    const { emit } = installBridge((_, p) => (p === '/timed' ? { status: 200, body: { timed: [{ ...due, state }] } } : null));
    mountTasksPage('&tab=sched');
    await screen.findAllByText('关台灯');
    state = 'due';
    act(() => emit('timed'));
    await waitFor(() => expect(screen.queryByText('关台灯')).toBeNull());
  });

  it('a running task that fails while another is shown says so; 查看 opens it, also from another page', async () => {
    let state = 'running';
    const { emit } = installBridge((m, p) => (isList(m, p) ? listed(WIRE_WORK.map((w) => (w.id === T3 ? { ...w, state, ended_at: state === 'failed' ? NOW / 1000 : null } : w))) : null));
    const { router } = mountTasksPage(`&tab=run&sel=${T2}`);
    await waitFor(() => expect(row(T3)).not.toBeNull());
    expect(screen.queryByText(NOTICE)).toBeNull();
    state = 'failed';
    act(() => emit('work'));
    const notice = await screen.findByText(NOTICE);
    await act(() => router.navigate({ to: '/' }));
    fireEvent.click(within(notice.closest<HTMLElement>('[role="alert"]')!).getByRole('button', { name: '查看' }));
    await waitFor(() => expect(row(T3)?.getAttribute('aria-pressed')).toBe('true'));
    expect(screen.getByRole('tab', { name: '历史记录' }).getAttribute('aria-selected')).toBe('true');
  });

  it('a change of many pieces at once reads every page again, though the later ones were just read', async () => {
    let taken = false;
    const { emit } = installBridge((m, p) => (!isList(m, p) ? null : p.includes('cursor=') ? listed(taken ? [] : [older(1)]) : listed(WIRE_WORK, 'c2')));
    mountTasksPage('&tab=done');
    await waitFor(() => expect(row(older(1).id)).toBeTruthy());
    taken = true;
    act(() => emit('work', { id: null, state: null, run_id: null, conversation_id: null }));
    await waitFor(() => expect(row(older(1).id)).toBeNull());
  });

  it('a row a new task pushes onto the second page stays listed, once', async () => {
    const last = WIRE_WORK.at(-1)!;
    const fresh = work({ id: 'e'.repeat(32), title: '新任务', state: 'done', created_at: NOW / 1000, ended_at: NOW / 1000 });
    let added = false;
    const { emit } = installBridge((m, p) =>
      !isList(m, p) ? null
      : p.includes('cursor=') ? listed([last, older(1)])
      : added ? listed([...WIRE_WORK.slice(0, 4), fresh, ...WIRE_WORK.slice(4, -1)], 'c3') : listed(WIRE_WORK, 'c2'));
    const { client } = mountTasksPage('&tab=done');
    const rows = (id: string) => document.querySelectorAll(`[data-row="${id}"]`).length;
    await waitFor(() => expect(rows(older(1).id)).toBe(1));
    expect(rows(last.id)).toBe(1);
    added = true;
    act(() => emit('work'));
    await waitFor(() => expect(rows(fresh.id)).toBe(1));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(rows(last.id)).toBe(1);
  });

  it('a later page that fails says the list is incomplete', async () => {
    installBridge((m, p) => (!isList(m, p) ? null : p.includes('cursor=') ? refuse(500, 'internal') : listed(WIRE_WORK, 'c2')));
    mountTasksPage();
    expect(await screen.findByText(/^读取较早的任务失败/)).toBeTruthy();
  });

  it('history: a search lists every hit, and an address opens a task past the first screenful', async () => {
    installBridge((m, p) => (isList(m, p) ? listed([...WIRE_WORK, ...Array.from({ length: 25 }, (_, i) => older(i + 1)), { ...older(26), title: 'Login page' }]) : null));
    mountTasksPage(`&tab=done&sel=${older(25).id}`);
    expect(await screen.findByRole('heading', { name: '旧任务 25' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('搜索历史任务'), { target: { value: '旧任务' } });
    const list = within(screen.getByRole('region', { name: '任务列表' }));
    fireEvent.click(await list.findByRole('button', { name: /加载更多/ }));
    expect(await list.findByText('旧任务 25')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('搜索历史任务'), { target: { value: 'login' } });
    expect(await list.findByText('Login page')).toBeTruthy();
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

describe('the user’s own coding sessions, with only 智能体会话 on', () => {
  beforeEach(() => {
    pluginsReset();
    pluginsOn('coding_sessions');
  });
  const picked = (id: string) => waitFor(() => expect(row(id)?.getAttribute('aria-pressed')).toBe('true'));

  it.each(['&tab=sessions', ''])('a link to one opens it in its tab (%s)', async (tab) => {
    installBridge();
    mountTasksPage(`${tab}&sel=${S_BROKE}`);
    await picked(S_BROKE);
    expect(screen.getByRole('tab', { name: '会话' }).getAttribute('aria-selected')).toBe('true');
    expect(await screen.findByText('改了跳转参数，运行测试时连接中断。')).toBeTruthy();
    await key('前往终端');
    fireEvent.click(await key('交给角色接着做'));
    await waitFor(() => expect(toasts().at(-1)).toMatch(/派发任务与定时任务/));
    expect(useChatInput.getState().words).toBeNull();
  });

  it('turned off, the sessions read before are gone and no more is asked about them', async () => {
    const { calls } = installBridge();
    mountTasksPage(`&tab=sessions&sel=${S_BROKE}`);
    await picked(S_BROKE);
    const before = calls.length;
    await act(async () => (pluginsReset(), pluginsOn('personal_agent')));
    expect(row(S_BROKE)).toBeNull();
    expect(calls.slice(before).filter((c) => c.path.startsWith('/coding-sessions'))).toEqual([]);
  });

  it('one that leaves the list takes its words with it, and no other takes its place', async () => {
    let listedNow = true;
    const { emit } = installBridge((m, p) => (m !== 'GET' || p !== '/coding-sessions' || listedNow ? null
      : { status: 200, body: { reading: 'on', sessions: [{ id: S_9A41, agent: 'codex', title: null, folder: 'pipeline', state: 'thinking', waiting_in: null, state_since: 1, last_activity_at: 1, can_jump: true, work_id: null }] } }));
    const { client } = mountTasksPage(`&tab=sessions&sel=${S_D0C2}`);
    await screen.findByText(/^重试加好了/);
    listedNow = false;
    act(() => emit('session', { kind: 'state' }));
    expect(await screen.findByText('这个会话已不可见')).toBeTruthy();
    expect(screen.queryByText('上传重试')).toBeNull();
    expect(screen.queryByText(/重试加好了/)).toBeNull();
    await waitFor(() => expect(JSON.stringify(client.getQueryCache().getAll().map((q) => q.state.data))).not.toContain('重试加好了'));
  });

  it('the first one stays picked while others move above it', async () => {
    const at = (id: string, state: string) => ({ id, agent: 'claude', title: id, folder: null, state, waiting_in: null, state_since: 1, last_activity_at: 1, can_jump: true, work_id: null });
    let sessions = [at('claude:a', 'done'), at('claude:b', 'done')];
    const { emit } = installBridge((_, p) => (p === '/coding-sessions' ? { status: 200, body: { reading: 'on', sessions } } : null));
    mountTasksPage('&tab=sessions');
    await picked('claude:a');
    sessions = [at('claude:a', 'done'), at('claude:b', 'thinking')];
    act(() => emit('session', { kind: 'state' }));
    await waitFor(() => expect(row('claude:b')?.textContent).toContain('思考中'));
    await picked('claude:a');
  });

  it('an approval decided on one leaves it open', async () => {
    const { writes } = installBridge();
    const { router } = mountTasksPage(`&tab=sessions&sel=${S_5E10}`);
    fireEvent.click(await screen.findByRole('button', { name: /^批准/ }));
    await settled();
    fireEvent.click(screen.getByRole('button', { name: /^确认批准/ }));
    await waitFor(() => expect(writes()).toMatchObject([{ path: `/approvals/${A1}/decision`, body: { decision: 'allow' } }]));
    await waitFor(() => expect(toasts().at(-1)).toMatch(/^已批准/));
    expect(sel(router)).toBe(S_5E10);
    await picked(S_5E10);
    expect(document.querySelector('[data-stub="ApprovalCard"]')).toBeNull();
  });

  it('she tells when the turn under way is done, and that can be taken back', async () => {
    const { writes } = installBridge();
    mountTasksPage(`&tab=sessions&sel=${S_9A41}`);
    fireEvent.click(await key('做完叫我'));
    fireEvent.click(await key('已设好'));
    await key('做完叫我');
    expect(writes()).toMatchObject([
      { method: 'POST', path: '/timed', body: { does: 'tell', event: { kind: 'session_done', agent: 'codex', session_id: S_9A41.slice('codex:'.length) } } },
      { method: 'DELETE' },
    ]);
  });

  it('a link to a session she dispatched picks its task', async () => {
    pluginsOn('coding_sessions', 'personal_agent');
    installBridge();
    mountTasksPage(`&sel=${S_C07A}`);
    await picked(T2);
  });

  it('a link to a session of a finished task picks it past the rows shown', async () => {
    pluginsOn('coding_sessions', 'personal_agent');
    const old = (n: number) => work({ id: `${n}`.padStart(16, '0'), title: `旧任务 ${n}`, engine: 'codex', session_id: n === 30 ? S_C07A : `own:${n}`, state: 'done', created_at: NOW / 1000 - n * 60, ended_at: NOW / 1000 - n * 60 });
    installBridge((m, p) => (isList(m, p) ? listed(Array.from({ length: 30 }, (_, i) => old(i + 1))) : null));
    mountTasksPage(`&sel=${S_C07A}`);
    expect(await screen.findByRole('heading', { name: '旧任务 30' })).toBeTruthy();
  });

  it('a reminder of every turn is not taken for that one, nor deleted by its key', async () => {
    const [agent, session_id] = S_9A41.split(':');
    const every = { id: 'e1', does: 'tell', text: '每次做完', instruction: null, at: null, clock: null, days: null, event: { kind: 'session_done', agent, session_id, every: true }, state: 'on', snoozed: false, conversation_id: null, scope_id: null,
      last_run_at: null, last_job_id: null, last_error: null, seen_at: null, handled_at: null, revision: 1, created_at: 1, updated_at: 1 };
    installBridge((m, p) => (m === 'GET' && p === '/timed' ? { status: 200, body: { timed: [every] } } : null));
    mountTasksPage(`&tab=sessions&sel=${S_9A41}`);
    await key('做完叫我');
    expect(screen.queryByRole('button', { name: '已设好' })).toBeNull();
  });

  it('免打扰 and a purge take the sessions read before off the page', async () => {
    let reading = 'on';
    const listed = { id: S_9A41, agent: 'codex', title: '旧标题', folder: 'pipeline', state: 'done', waiting_in: null, state_since: 1, last_activity_at: 1, can_jump: true, work_id: null };
    installBridge((m, p) => (m === 'GET' && p === '/coding-sessions' ? { status: 200, body: { reading, sessions: reading === 'on' ? [listed] : [] } } : null));
    const { client } = mountTasksPage(`&tab=sessions&sel=${S_9A41}`);
    await picked(S_9A41);
    reading = 'paused';
    act(() => dropRecordReads(client, 'quiet'));
    await waitFor(() => expect(row(S_9A41)).toBeNull());
    expect(document.body.textContent).not.toContain('旧标题');
  });

  it('a link to a session no longer listed says so of sessions, not of tasks', async () => {
    installBridge();
    mountTasksPage('&sel=claude:gone');
    await waitFor(() => expect(screen.getByRole('tab', { name: '会话' }).getAttribute('aria-selected')).toBe('true'));
  });

  it('the log formats only what the agent said, and 更早 puts what came before above, read from where the last part began', async () => {
    const { calls } = installBridge();
    mountTasksPage(`&tab=sessions&sel=${S_D0C2}`);
    fireEvent.click(await screen.findByRole('button', { name: /^经过/ }));
    const steps = within(await screen.findByRole('list', { name: '经过' }));
    expect(steps.getByText('重试加好了', { selector: 'strong' })).toBeTruthy();
    expect(steps.getAllByRole('columnheader').map((c) => c.textContent)).toEqual(['情况', '处理']);
    expect(steps.getByText(/\*\* 24 passed \*\*/, { selector: 'pre' })).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: '更早' }));
    await waitFor(() => expect(steps.getAllByRole('listitem').map((s) => s.textContent)).toEqual(expect.arrayContaining([
      expect.stringMatching(/工具src\/upload\/queue\.ts$/), expect.stringMatching(/工具npm test -- upload$/),
    ])));
    expect(calls.map((c) => c.path)).toContain(`/coding-sessions/${S_D0C2}?before=48213`);
    expect(screen.queryByRole('button', { name: '更早' })).toBeNull();
  });

  it('the log is read again only when its own session moved, and 更早 under way still arrives', async () => {
    const at = (id: string, last_activity_at: number) => ({ id, agent: 'claude', title: id, folder: null, state: 'thinking', waiting_in: null, state_since: 1, last_activity_at, can_jump: true, work_id: null });
    let sessions = [at(S_D0C2, 1), at(S_BROKE, 1)];
    let release = () => {};
    const held = new Promise<null>((done) => { release = () => done(null); });
    const { calls, emit } = installBridge(async (_, p) => (p === '/coding-sessions' ? { status: 200, body: { reading: 'on', sessions } } : p.endsWith('?before=48213') ? held : null));
    const reads = (path: string) => calls.filter((c) => c.path === path).length;
    mountTasksPage(`&tab=sessions&sel=${S_D0C2}`);
    const steps = await screen.findByRole('button', { name: /^经过/ });
    if (steps.getAttribute('aria-expanded') !== 'true') fireEvent.click(steps); // the page keeps it as it was last left
    fireEvent.click(await screen.findByRole('button', { name: '更早' }));
    await waitFor(() => expect(reads(`/coding-sessions/${S_D0C2}?before=48213`)).toBe(1));
    const before = reads(`/coding-sessions/${S_D0C2}`);
    const moved = async (next: typeof sessions) => {
      const lists = reads('/coding-sessions');
      sessions = next;
      act(() => emit('session', { kind: 'state' }));
      await waitFor(() => expect(reads('/coding-sessions')).toBe(lists + 1));
      await settled();
    };
    await moved([at(S_D0C2, 1), at(S_BROKE, 2)]);
    await moved([at(S_D0C2, 2), at(S_BROKE, 2)]);
    expect(reads(`/coding-sessions/${S_D0C2}`)).toBe(before);
    await act(async () => release());
    await waitFor(() => expect(reads(`/coding-sessions/${S_D0C2}`)).toBe(before + 1));
    expect(reads(`/coding-sessions/${S_D0C2}?before=48213`)).toBe(2);
    expect(screen.getByText('上传失败时自动重试三次，每次间隔翻倍')).toBeTruthy();
  });

  it('a list read that failed as the session moved still brings its log, once 重试 reads the list', async () => {
    let list: { status: number; body: unknown } = { status: 200, body: null };
    const show = (state: string) => { list = { status: 200, body: { reading: 'on', sessions: [{ id: S_D0C2, agent: 'claude', title: '重试', folder: null, state, waiting_in: null, state_since: 1, last_activity_at: 1, can_jump: true, work_id: null }] } }; };
    show('thinking');
    const { calls, emit } = installBridge((_, p) => (p === '/coding-sessions' ? list : null));
    const logs = () => calls.filter((c) => c.path === `/coding-sessions/${S_D0C2}`).length;
    mountTasksPage(`&tab=sessions&sel=${S_D0C2}`);
    await screen.findByRole('button', { name: /^经过/ });
    const before = logs();
    list = { status: 503, body: { error: 'busy' } };
    act(() => emit('session', { kind: 'state' }));
    const again = await screen.findByRole('button', { name: '重试' });
    expect(logs()).toBe(before);
    show('done');
    fireEvent.click(again);
    await waitFor(() => expect(logs()).toBe(before + 1));
  });
});
