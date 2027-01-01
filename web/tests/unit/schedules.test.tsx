import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../../protocol/i18n/en/tasks.json' with { type: 'json' };
import ja from '../../../protocol/i18n/ja/tasks.json' with { type: 'json' };
import zh from '../../../protocol/i18n/zh-Hans/tasks.json' with { type: 'json' };
import type { AgentdResponse } from '../../src/bridge/protocol';
import { refetchFailedWhenAgentdUp } from '../../src/data/agentdUp';
import { NOW } from '../../src/mock/fixtures';
import { C1 } from '../../src/mock/fixtures/ids';
import { useChatInput } from '../../src/shell/chatInput';
import { navRoute } from '../../src/shell/nav';
import { getPlugins } from '../../src/shell/plugins';
import { resolveWorkRoute } from '../../src/shell/resolveWorkRoute';
import { pluginsOn, pluginsReset } from './plugins';
import { installBridge, mountTasksPage, row } from './tasksPageMount';
import { WIRE_WORK_APPROVAL } from './workApproval';

beforeEach(() => {
  pluginsOn('personal_agent');
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
});

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
  pluginsReset();
});

const SCOPE = '5c0be1f2a3d4e5f60718293a4b5c6d7e';
const ONCE = { id: 'once', does: 'work', text: '订会议室', instruction: '订周五的会议室', at: NOW / 1000 + 3600, clock: null, days: null, event: null, state: 'on', snoozed: false, conversation_id: null, scope_id: null, last_run_at: null, last_job_id: null, last_error: null };
const button = (name: string | RegExp) => screen.findByRole('button', { name });
const setTime = (form: HTMLElement, at: string) => {
  const hour = within(form).getByRole('spinbutton', { name: '时间 时' });
  fireEvent.paste(hour, { clipboardData: { getData: () => at } });
  fireEvent.keyDown(hour, { key: 'Enter' });
};

describe('schedules', () => {
  it('the switch pauses one and turns it on again', async () => {
    const { writes } = installBridge();
    mountTasksPage('&tab=sched&sel=schedule-1');
    for (const state of ['off', 'on']) {
      fireEvent.click(await screen.findByRole('switch', { name: '启用「日报」' }));
      await waitFor(() => expect(writes().at(-1)).toEqual({ method: 'PUT', path: '/timed/schedule-1', body: { state } }));
      await waitFor(() => expect(screen.getByRole('switch', { name: '启用「日报」' }).getAttribute('aria-checked')).toBe(String(state === 'on')));
    }
  });

  it.each([['zh-Hans', zh], ['en', en], ['ja', ja]])('a time that has passed names a way on that the page has (%s)', (_, tasks) => {
    expect(tasks.schedules.error.time_passed).toContain(tasks.editor.date);
  });

  it('one that comes once keeps its time when only its words are edited', async () => {
    const { writes } = installBridge((m, p) => (m === 'GET' && p === '/timed' ? { status: 200, body: { timed: [ONCE] } } : null));
    mountTasksPage('&tab=sched&sel=once');
    fireEvent.click(await button('编辑'));
    const form = await screen.findByRole('form', { name: /编辑定时任务/ });
    fireEvent.change(within(form).getByLabelText('标题'), { target: { value: '订大会议室' } });
    fireEvent.click(await button('保存'));
    await waitFor(() => expect(writes()).toEqual([{ method: 'PUT', path: '/timed/once', body: { text: '订大会议室' } }]));
  });

  it('one that comes once and was missed takes a new day in the editor, not one that is over', async () => {
    const { writes } = installBridge((m, p) => (m === 'GET' && p === '/timed' ? { status: 200, body: { timed: [{ ...ONCE, at: NOW / 1000 - 86_400, state: 'missed', last_error: 'missed' }] } } : null));
    mountTasksPage('&tab=sched&sel=once');
    fireEvent.click(await button('编辑'));
    const form = await screen.findByRole('form', { name: /编辑定时任务/ });
    const day = (n: number) => new Date(NOW + n * 86_400_000).toLocaleDateString('sv');
    fireEvent.change(within(form).getByLabelText('日期'), { target: { value: day(-2) } });
    expect((await button('保存')).getAttribute('aria-disabled')).toBe('true');
    fireEvent.change(within(form).getByLabelText('日期'), { target: { value: day(2) } });
    setTime(form, '09:30');
    fireEvent.click(await button('保存'));
    await waitFor(() => expect(writes()).toEqual([{ method: 'PUT', path: '/timed/once', body: { at: new Date(`${day(2)}T09:30`).getTime() / 1000 } }]));
  });

  it('an edit saves the new time, days and instruction, and the detail shows them', async () => {
    const { writes } = installBridge();
    mountTasksPage('&tab=sched&sel=schedule-1');
    fireEvent.click(await button('编辑'));
    const form = await screen.findByRole('form', { name: /编辑定时任务/ });
    fireEvent.change(within(form).getByLabelText('执行指令'), { target: { value: '总结今日提交与未决问题' } });
    setTime(form, '19:00');
    fireEvent.click(within(form).getByRole('button', { name: '周六' }));
    fireEvent.click(await button('保存'));
    await waitFor(() => expect(writes()).toEqual([
      { method: 'PUT', path: '/timed/schedule-1', body: { instruction: '总结今日提交与未决问题', clock: '19:00', days: [1, 2, 3, 4, 5, 6] } },
    ]));
    expect(await screen.findByText(/^每周一、二、三、四、五、六 19:00$/, { selector: '[title]' })).toBeTruthy();
  });

  const EVERY = { ...ONCE, id: 'every', clock: '18:30', days: [1, 2, 3, 4, 5] };
  const WAITS = { ...ONCE, id: 'waits', at: null, event: { kind: 'session_done', every: true, agent: 'codex', project: 'app' } };
  const later = NOW / 1000 + 7200;
  it.each([
    ['its moment', ONCE, { at: later }],
    ['its clock time and days', EVERY, { at: later, clock: '20:00', days: [6] }],
    ['what it waits for', WAITS, { event: { kind: 'session_done', every: true, agent: 'claude', project: 'web' } }],
    ['its words and place', EVERY, { instruction: '订周一的会议室', scope_id: SCOPE, conversation_id: C1 }],
    ['its kind', EVERY, { does: 'tell', instruction: null }],
  ])('one that chat changed while the editor was open keeps the change when only its title is edited: %s', async (_, was, moved) => {
    let now: object = was;
    const { writes, calls, emit } = installBridge((m, p) => (p !== '/timed' && p !== `/timed/${was.id}` ? null : m === 'GET' ? { status: 200, body: { timed: [now] } } : { status: 200, body: { entry: now } }));
    mountTasksPage(`&tab=sched&sel=${was.id}`);
    fireEvent.click(await button('编辑'));
    const form = await screen.findByRole('form', { name: /编辑定时任务/ });
    now = { ...was, ...moved };
    const reads = () => calls.filter((c) => c.method === 'GET' && c.path === '/timed').length;
    const before = reads();
    emit('timed');
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    fireEvent.change(within(form).getByLabelText('标题'), { target: { value: '新标题' } });
    fireEvent.click(await button('保存'));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]!.body).toEqual({ text: '新标题' });
  });

  it.each([
    ['the clock time', { clock: '19:00' }, (form: HTMLElement) => setTime(form, '19:00')],
    ['the days', { days: [1, 2, 3, 4, 5, 6] }, (form: HTMLElement) => fireEvent.click(within(form).getByRole('button', { name: '周六' }))],
    ['what starts it', { event: { kind: 'session_done', every: true } }, (form: HTMLElement) => fireEvent.click(within(form).getByRole('radio', { name: /会话/ }))],
  ])('an edit of %s sends no other part of the time', async (_, sent, edit) => {
    const { writes } = installBridge((m, p) => (m === 'GET' && p === '/timed' ? { status: 200, body: { timed: [EVERY] } } : null));
    mountTasksPage('&tab=sched&sel=every');
    fireEvent.click(await button('编辑'));
    edit(await screen.findByRole('form', { name: /编辑定时任务/ }));
    fireEvent.click(await button('保存'));
    await waitFor(() => expect(writes()).toHaveLength(1));
    const { clock, days, at, event } = writes()[0]!.body as Record<string, unknown>;
    expect(JSON.parse(JSON.stringify({ clock, days, at, event }))).toEqual(sent);
  });

  it.each([
    ['the clock time', { clock: '19:00', days: [1, 2, 3, 4, 5] }, (form: HTMLElement) => setTime(form, '19:00')],
    ['the days', { clock: '18:30', days: [1, 2, 3, 4, 5, 6] }, (form: HTMLElement) => fireEvent.click(within(form).getByRole('button', { name: '周六' }))],
    ['the instruction', { does: 'work', instruction: '订两间', scope_id: null, conversation_id: null }, (form: HTMLElement) => fireEvent.change(within(form).getByLabelText('执行指令'), { target: { value: '订两间' } })],
  ])('an edit of %s sends all that goes with it when chat made the entry a one-off reminder while the editor was open', async (_, sent, edit) => {
    let now: object = EVERY;
    const { writes, calls, emit } = installBridge((m, p) => (p !== '/timed' && p !== '/timed/every' ? null : { status: 200, body: m === 'GET' ? { timed: [now] } : { entry: now } }));
    const { client } = mountTasksPage('&tab=sched&sel=every');
    fireEvent.click(await button('编辑'));
    const form = await screen.findByRole('form', { name: /编辑定时任务/ });
    now = { ...EVERY, does: 'tell', instruction: null, at: later, clock: null, days: null };
    const before = calls.length;
    emit('timed');
    await waitFor(() => expect(calls.slice(before).some((c) => c.path === '/timed')).toBe(true));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    edit(form);
    fireEvent.click(await button('保存'));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]!.body).toEqual(sent);
  });

  it('a new one is saved with the picked time, folder and conversation; one whose save failed keeps its key when sent again, so it is not made twice', async () => {
    let answer: AgentdResponse<unknown> | null = { status: 500, body: { error: 'internal' }, error: { code: 'internal' } };
    const { calls } = installBridge((m, p) => (m === 'POST' && p === '/timed' ? answer : null));
    mountTasksPage('&tab=sched');
    fireEvent.click(await button(/新建定时任务/));
    const form = await screen.findByRole('form', { name: /新建/ });
    fireEvent.change(within(form).getByLabelText('标题'), { target: { value: '晨间待办检查' } });
    fireEvent.change(within(form).getByLabelText('执行指令'), { target: { value: '梳理今日优先事项' } });
    setTime(form, '09:30');
    await within(form).findByRole('option', { name: '/Users/lin/Documents/周报' });
    fireEvent.change(within(form).getByLabelText('授权资料'), { target: { value: SCOPE } });
    fireEvent.change(within(form).getByLabelText('关联对话'), { target: { value: C1 } });
    const sent = () => calls.filter((c) => c.method === 'POST');
    fireEvent.click(await button('保存定时'));
    await waitFor(async () => expect((await button('保存定时')).getAttribute('aria-busy')).toBeNull());
    expect(sent()).toHaveLength(1);
    answer = null;
    fireEvent.click(await button('保存定时'));
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(sent()[1]!.body).toEqual({ does: 'work', text: '晨间待办检查', instruction: '梳理今日优先事项', clock: '09:30', days: [1, 2, 3, 4, 5], scope_id: SCOPE, conversation_id: C1 });
    expect(sent()[1]!.headers?.['Idempotency-Key']).toBeTruthy();
    expect(sent()[1]!.headers).toEqual(sent()[0]!.headers);
  });

  it('two clicks on 立即运行 start one run; 删除 asks first', async () => {
    const { writes } = installBridge();
    mountTasksPage('&tab=sched&sel=schedule-1');
    const run = await button('立即运行');
    fireEvent.click(run);
    fireEvent.click(run);
    await waitFor(() => expect(run.getAttribute('aria-busy')).toBeNull());
    expect(writes().map((c) => c.path)).toEqual(['/timed/schedule-1/run']);
    fireEvent.click(await button('删除定时任务'));
    const ask = await screen.findByRole('dialog', { name: '确认删除「日报」？' });
    expect(writes()).toHaveLength(1);
    fireEvent.click(within(ask).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(document.querySelector('[data-row="schedule-1"]')).toBeNull());
    expect(writes().at(-1)).toMatchObject({ method: 'DELETE', path: '/timed/schedule-1' });
  });

  it('one whose folder was taken back or could not be read cannot run', async () => {
    const scoped = { id: 'schedule-9', does: 'work', text: '周报汇总', instruction: '汇总', at: null, clock: null, days: null, event: { kind: 'session_done', every: true }, state: 'off', conversation_id: null, scope_id: SCOPE, last_run_at: null, last_job_id: null, last_error: null };
    const scope = { scope_id: SCOPE, revision: 1, kind: 'directory', roots: [{ path: '~/a' }], files: [], output: { path: '~/out' }, created_at: 1 };
    const run = async (scopes: AgentdResponse<unknown>) => {
      cleanup();
      installBridge((m, p) => (m !== 'GET' ? null : p === '/timed' ? { status: 200, body: { timed: [scoped] } } : p === '/agent/scopes' ? scopes : null));
      mountTasksPage('&tab=sched&sel=schedule-9');
      await screen.findAllByText(/^(~\/a|原授权当前不可用|未能读取)/);
      return (await button('立即运行')).getAttribute('aria-disabled');
    };
    const read = (revoked: boolean) => ({ status: 200, body: { scopes: [{ ...scope, revoked }] } });
    expect(await run(read(false))).toBeNull();
    expect(await run(read(true))).toBe('true');
    expect(await run({ status: 500, body: null, error: { code: 'internal' } })).toBe('true');
  });
  it('folders and conversations that could not be read while agentd was away are read when it is back, and the task can run', async () => {
    const scoped = { id: 'schedule-9', does: 'work', text: '周报汇总', instruction: '汇总', at: null, clock: null, days: null, event: { kind: 'session_done', every: true }, state: 'off', conversation_id: null, scope_id: SCOPE, last_run_at: null, last_job_id: null, last_error: null };
    const scope = { scope_id: SCOPE, revision: 1, kind: 'directory', roots: [{ path: '~/a' }], files: [], output: { path: '~/out' }, created_at: 1, revoked: false };
    let up = false;
    const { bridge } = installBridge((m, p) => (m !== 'GET' ? null : p === '/timed' ? { status: 200, body: { timed: [scoped] } }
      : p !== '/agent/scopes' ? null : up ? { status: 200, body: { scopes: [scope] } } : { status: 0, body: null, error: { code: 'offline' } }));
    const snap = await bridge.app.runtime();
    const followers: Array<(s: typeof snap) => void> = [];
    vi.spyOn(bridge.app, 'onRuntime').mockImplementation((f) => (followers.push(f), () => {}));
    const { client } = mountTasksPage('&tab=sched&sel=schedule-9');
    refetchFailedWhenAgentdUp(client, (f) => bridge.app.onRuntime(f));
    await waitFor(async () => expect((await button('立即运行')).getAttribute('aria-disabled')).toBe('true'));
    up = true;
    for (const agentd_connection of ['offline', 'connected'] as const) await act(async () => followers.forEach((f) => f({ ...snap, agentd_connection })));
    await waitFor(async () => expect((await button('立即运行')).getAttribute('aria-disabled')).toBeNull());
  });
});

describe('reminders', () => {
  it('each shows when it goes off; 取消 cancels it, and says so when it went off meanwhile', async () => {
    const { writes } = installBridge((_, p) => (p === '/timed/c0f6a7b8c9d0' ? { status: 404, body: { error: 'unknown_timed' }, error: { code: 'unknown_timed' } } : null));
    mountTasksPage('&tab=sched');
    const reminders = within(await screen.findByRole('group', { name: '提醒' }));
    expect(reminders.getByText('今天 15:00')).toBeTruthy();
    // Put off past its hour, a daily one still repeats at that hour.
    expect(reminders.getByText('今天 14:45 · 每天 14:30')).toBeTruthy();
    fireEvent.click(reminders.getByRole('button', { name: '取消提醒「交报销单」' }));
    await waitFor(() => expect(reminders.queryByText('交报销单')).toBeNull());
    expect(writes().map((c) => c.path)).toEqual(['/timed/c0a1b2c3d4e5']);
    await act(async () => fireEvent.click(reminders.getByRole('button', { name: '取消提醒「周会」' })));
    expect(await screen.findByText(/提醒「周会」没有取消/)).toBeTruthy();
  });

  const threeReminders = () => {
    let left = ['甲', '乙', '丙'].map((text, i) => ({ ...ONCE, id: `r${i}`, does: 'tell', text, instruction: null, at: ONCE.at + i }));
    return installBridge((m, p) => {
      if (!p.startsWith('/timed')) return null;
      if (m === 'DELETE') left = left.filter((e) => p !== `/timed/${e.id}`);
      return { status: 200, body: { timed: left } };
    });
  };

  // The browser counts the clicks at one spot, also when another key has come under the pointer in between.
  it('a double click on 取消 of a row cancels that one, not the one that moves up', async () => {
    const { writes } = threeReminders();
    mountTasksPage('&tab=sched&sel=r2');
    fireEvent.click(await button('取消提醒「甲」'), { detail: 1 });
    await waitFor(() => expect(row('r0')).toBeNull());
    await act(async () => fireEvent.click(within(row('r1')!.parentElement!).getByRole('button', { name: '取消提醒「乙」' }), { detail: 2 }));
    expect(writes().map((c) => c.path)).toEqual(['/timed/r0']);
  });

  it.each([['a double click', 2], ['a second Enter', 0]])('%s on the delete key of the foot bar deletes one entry', async (_, detail) => {
    const { writes } = threeReminders();
    mountTasksPage('&tab=sched&sel=r1');
    const key = () => document.querySelector<HTMLElement>('button[data-icon="del"]')!;
    await waitFor(() => expect(key().getAttribute('aria-label')).toBe('取消提醒「乙」'));
    key().focus();
    fireEvent.click(key(), { detail: detail && 1 });
    await waitFor(() => expect(row('r1')).toBeNull());
    expect(key().getAttribute('aria-label')).toBe('取消提醒「甲」');
    // A click goes to what is under the pointer, a key press to what has the focus.
    await act(async () => fireEvent.click(detail ? key() : document.activeElement!, { detail }));
    expect(writes().map((c) => c.path)).toEqual(['/timed/r1']);
  });

  it('a double click on the delete key of a reminder does not ask to delete the work that is picked next', async () => {
    let left: object[] = [{ ...ONCE, id: 'r0', does: 'tell', text: '甲', instruction: null }, ONCE];
    const { writes } = installBridge((m, p) => {
      if (!p.startsWith('/timed')) return null;
      if (m === 'DELETE') left = [ONCE];
      return { status: 200, body: { timed: left } };
    });
    mountTasksPage('&tab=sched&sel=r0');
    await waitFor(() => expect(row('r0')).not.toBeNull());
    fireEvent.click(document.querySelector('button[data-icon="del"]')!, { detail: 1 });
    const next = await button('删除定时任务');
    await act(async () => fireEvent.click(next, { detail: 2 }));
    expect(screen.queryByText(/确认删除/)).toBeNull();
    expect(writes().map((c) => c.path)).toEqual(['/timed/r0']);
  });

  it('with the plug-ins a new install has, the page opens on them, sets and pauses one, and offers nothing of schedules', async () => {
    pluginsReset();
    const { writes } = installBridge();
    mountTasksPage();
    const reminders = within(await screen.findByRole('group', { name: '提醒' }));
    expect(screen.getByRole('tab', { name: /定时/ }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(reminders.getByRole('button', { name: '取消提醒「周会」' }));
    await waitFor(() => expect(reminders.queryByText('周会')).toBeNull());
    expect(writes().map((c) => c.path)).toEqual(['/timed/c0f6a7b8c9d0']);
    expect(screen.queryByRole('button', { name: '新建定时任务' })).toBeNull();
    fireEvent.click(await button('新建提醒'));
    const form = await screen.findByRole('form', { name: '新建提醒' });
    expect(within(form).queryByLabelText('执行指令')).toBeNull();
    fireEvent.change(within(form).getByLabelText('标题'), { target: { value: '浇花' } });
    fireEvent.click(within(form).getByRole('radio', { name: '按星期重复' }));
    setTime(form, '09:00');
    fireEvent.click(await button('保存定时'));
    fireEvent.click(await screen.findByRole('switch', { name: '启用「浇花」' }));
    await waitFor(() => expect(writes().slice(1)).toEqual([
      { method: 'POST', path: '/timed', body: { does: 'tell', text: '浇花', clock: '09:00', days: [1, 2, 3, 4, 5] } },
      { method: 'PUT', path: expect.stringMatching('^/timed/'), body: { state: 'off' } },
    ]));
    expect(await reminders.findByText(/^已暂停 · 每个工作日 09:00$/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '立即运行' })).toBeNull();
  });

  it('with the plug-ins a new install has, a jump to what waits for the user lands on the list that holds it', async () => {
    pluginsReset();
    installBridge((_, p) => (p === '/approvals' ? { status: 200, body: { approvals: [{ ...WIRE_WORK_APPROVAL, title: '记住这件事' }] } } : null));
    const to = resolveWorkRoute(getPlugins(), { kind: 'pending' });
    mountTasksPage(navRoute(to).replace('/tasks?', '&'));
    expect(await screen.findAllByText(/记住这件事/)).not.toEqual([]);
  });

  it('with none set, 定时 says how to set one, and 打开对话 opens the chat', async () => {
    pluginsReset();
    installBridge((_, p) => (p === '/timed' ? { status: 200, body: { timed: [] } } : null));
    mountTasksPage('&tab=sched');
    expect(await screen.findByText(/十分钟后提醒我喝水/)).toBeTruthy();
    useChatInput.setState({ words: null });
    fireEvent.click(await button('打开对话'));
    expect(useChatInput.getState().words).toBe('');
  });
});
