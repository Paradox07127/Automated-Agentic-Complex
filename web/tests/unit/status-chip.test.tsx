import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChipRoot } from '../../src/surfaces/desktop/ChipRoot';
import type { DesktopPresence } from '../../src/surfaces/desktop/tags/presence';
import { desktopHarness, pendingOf, state } from './desktopHarness';
import { stubMatchMedia } from './mediaStub';

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
});

const over = { open: false, side: 'right', compact: false, over: true } as const;

function mount() {
  const h = desktopHarness('#/chip');
  render(<ChipRoot />);
  return h;
}
/** `mount` with the pointer on her, which shows all that goes on. */
async function mountOver() {
  const h = mount();
  await h.push.state(state({ dock: over }));
  return h;
}
const press = (name: string) => act(async () => void fireEvent.click(screen.getByRole('button', { name })));

it('marks agentd as away, and opens 诊断 once it did not come back', async () => {
  const h = desktopHarness('#/chip');
  const snap = await h.bridge.app.runtime();
  let push: (s: typeof snap) => void = () => {};
  vi.spyOn(h.bridge.app, 'onRuntime').mockImplementation((cb) => ((push = cb), () => {}));
  render(<ChipRoot />);
  await h.push.presence({ offline: true });
  expect(screen.queryByRole('button', { name: '未接入' })).toBeNull();
  act(() => push({ ...snap, processes: { ...snap.processes, agentd: { ...snap.processes.agentd, state: 'failed' } } }));
  await press('未接入');
  expect(h.openMain.mock.calls[0]![0]).toMatch(/^\/diag\?/);
});

it('opens what waits: a folded approval in her bubble, else a question, a session or a reminder where it can be answered', async () => {
  const h = mount();
  const action = vi.spyOn(h.bridge.desktop, 'action').mockResolvedValue();
  const jump = vi.spyOn(h.bridge.open, 'jumpToSession').mockResolvedValue();
  const card = (id: string, collapsed: boolean) => ({ id, kind: 'approval', at: 1, collapsed, item: { id, display_session: 'claude:a' } }) as never;
  const waits = (id: string) => ({ id, status: 'needs_you' as const, own_app: false, updated_at: 1 });
  await h.push.state(state({ waiting: 2 }));
  await h.push.presence({ sessions: [waits('claude:a'), waits('claude:b')] });
  await h.push.cards(card('a1', true));
  await press('待处理 2 项');
  expect(action.mock.calls).toEqual([['openStack']]);
  await h.push.cards(card('a1', false));
  await press('待处理 2 项');
  expect(jump.mock.calls).toEqual([['claude:b']]);
  await h.push.presence({ pending: pendingOf({ questions: [{ title: '用哪个分支？' }] }) });
  await press('待处理 2 项');
  expect(h.openMain.mock.lastCall![0]).toMatch(/^\/(tasks|overview)\?/);
  await h.push.presence({ pending: pendingOf({ reminders: [{ id: 'r1', at: Date.now() / 1000 + 3600, state: 'due' }] }) });
  await press('提醒 1 条');
  expect(h.openMain.mock.lastCall![0]).toMatch(/reminders|sched/);
  expect(action).toHaveBeenCalledOnce();
});

it('a session that waits opens on its page with a notice when its terminal cannot come forward, and stays behind an activated app', async () => {
  const h = mount();
  const notice = vi.spyOn(h.bridge.desktop, 'notice');
  const jump = vi.spyOn(h.bridge.open, 'jumpToSession').mockRejectedValueOnce({ code: 'failed', detail: 'Claude Desktop 未运行' });
  await h.push.state(state({ waiting: 1 }));
  await h.push.presence({ sessions: [{ id: 'claude:a', status: 'needs_you', own_app: false, updated_at: 1 }] });
  await press('待处理 1 项');
  expect(notice).toHaveBeenLastCalledWith('操作失败：Claude Desktop 未运行');
  expect(h.openMain.mock.lastCall![0]).toMatch(/^\/tasks\?tab=sessions&sel=claude%3Aa/);

  h.openMain.mockClear();
  notice.mockClear();
  jump.mockResolvedValueOnce('Claude Desktop 中未找到该会话，已切换到 Claude Desktop');
  await press('待处理 1 项');
  expect(notice).toHaveBeenLastCalledWith('Claude Desktop 中未找到该会话，已切换到 Claude Desktop');
  expect(h.openMain).not.toHaveBeenCalled();
});

it.each([
  ['claude:a', /^\/tasks\?tab=sessions&sel=claude%3Aa/],
  ['own:a', /^\/tasks\?sel=own%3Aa/],
  [null, /^\/tasks\?tab=sessions$/],
])('an engine at work opens its session (%s)', async (session_id, route) => {
  const h = await mountOver();
  await h.push.presence({ role: role(), agents: [{ agent: 'claude', sessions: 1, titles: [], session_id }] });
  await press('Claude Code 工作中 │ 会话 1 个');
  expect(h.openMain.mock.lastCall![0]).toMatch(route);
});

it('shows while she records', async () => {
  const h = mount();
  await h.push.presence({});
  await h.push.cards({ id: 'voice-hint', kind: 'notice', variant: 'voice', at: 1, phase: 'listening', title: '正在录音' });
  screen.getByRole('img', { name: '录音中' });
});

type Role = NonNullable<DesktopPresence['role']>;
const role = (extra: Partial<Role> = {}): Role =>
  ({ state: 'idle', tool: null, run_id: extra.state ? 'r1' : null, since: null, background: [], failed: [], body: { activity: null, mood: null, mood_why: null }, ...extra });
const body = (activity: Role['body']['activity'], run = 'idle', tool: Role['tool'] = null): DesktopPresence =>
  ({ role: role({ state: run, tool, run_id: run === 'idle' ? null : 'r1', body: { activity, mood: null, mood_why: null } }) });
/** The names of the marks under her face, top down. */
const marks = () => [...document.querySelectorAll('[data-item]:not([data-item="mood"]) > [aria-label]')].map((el) => el.getAttribute('aria-label'));
const tipOf = (item: string) => {
  fireEvent.mouseEnter(document.querySelector(`[data-item="${item}"]`)!);
  return Array.from(screen.getByRole('tooltip').children, (line) => line.textContent);
};

it('gives each tool and feature of hers a mark of its own, and what the user sees her body do none', async () => {
  const h = await mountOver();
  for (const activity of ['cards', 'tea', 'read', 'sit', 'window_top', 'short_walk', 'accompany'] as const) {
    await h.push.presence(body(activity));
    expect(marks(), activity).toEqual([]);
  }
  const shapes = new Map<string, string>();
  const tools = ['command', 'read', 'write', 'search', 'web', 'recall', 'control', 'guide', 'move', 'outfit', 'remember', 'schedule', 'dispatch', 'manual', 'settings', 'mcp', 'other'] as const;
  const cases: DesktopPresence[] = [
    body(null, 'thinking'), body(null, 'compacting'), ...tools.map((tool) => body(null, 'running_tool', tool)),
    ...(['motion', 'capture', 'check', 'thought', 'brief', 'memory', 'screen_log', 'habits'] as const).map((task) => ({ role: role(), tasks: [task] })),
    { role: role({ background: [{ run_id: 'b', title: '查资料', tool: null }] }) },
    { role: role(), agents: [{ agent: 'claude', sessions: 1, titles: [], session_id: null }] }, { role: role(), agents: [{ agent: 'codex', sessions: 1, titles: [], session_id: null }] },
    // Last: a glance stays for a moment.
    body('observe'),
  ];
  for (const presence of cases) {
    await h.push.presence({ agents: [], tasks: [], ...presence });
    const [mark, ...more] = marks();
    expect([mark, more]).toEqual([expect.any(String), []]);
    expect(mark).not.toMatch(/presence|undefined/);
    shapes.set(mark!, document.querySelector('[data-item]:not([data-item="mood"]) svg')!.innerHTML);
  }
  expect([shapes.size, new Set(shapes.values()).size]).toEqual([cases.length, cases.length]);
});

it('of all that goes on shows what matters most to the user first, and folds the rest into the last mark', async () => {
  const h = await mountOver();
  const t = Date.now() / 1000;
  const busy: DesktopPresence = {
    sampled_at: t, role: role({ state: 'running_tool', tool: 'web', background: [{ run_id: 'b', title: '写周报', tool: 'write' }], body: { activity: 'sit', mood: null, mood_why: null } }),
    agents: [{ agent: 'claude', sessions: 2, titles: ['修登录'], session_id: null }, { agent: 'codex', sessions: 1, titles: [], session_id: null }], tasks: ['memory', 'motion'], focus: { until: t + 90, round: 1, rounds: 1, resting: false },
  };
  await h.push.presence(busy);
  expect(marks()).toEqual(['上网查资料中', '后台任务 1 个', 'Claude Code 工作中 │ 会话 2 个']);
  screen.getByText('+4');
  expect(tipOf('agent:claude')).toEqual(['Claude Code 工作中 │ 会话 2 个', '修登录', 'Codex 工作中 │ 会话 1 个', '生成动作中', '专注 剩余 2 分钟', '整理记忆中']);
  await h.push.state(state({ dock: over, waiting: 1, unread: { count: 1, text: '在吗' } }));
  await h.push.presence({ ...busy, pending: pendingOf({ reminders: [{ id: 'r', at: 1, state: 'due' }] }) });
  expect(marks()).toEqual(['上网查资料中', '后台任务 1 个', 'Claude Code 工作中 │ 会话 2 个', '待处理 1 项', '提醒 1 条', '未读 1 条']);
  await h.push.state(state({ dock: over, downloads: 2 }));
  await h.push.presence({ role: role({ body: { activity: 'accompany', mood: null, mood_why: null } }), agents: [{ agent: 'codex', sessions: 1, titles: [], session_id: null }], tasks: [], focus: null, pending: pendingOf({}) });
  expect(marks()).toEqual(['Codex 工作中 │ 会话 1 个', '下载中 2 项']);
});

it('tells how far the game dailies are, and the task under way in the tip', async () => {
  const h = await mountOver();
  const told = async (dailies: DesktopPresence['dailies']) => {
    await h.push.presence({ ...body(null), dailies });
    return marks();
  };
  const endfield = { game: 'endfield', task: '信用商店', done: 1, total: 3, stopping: false } as const;
  expect(await told([{ ...endfield, task: null, done: 0, total: 0 }])).toEqual(['准备终末地日常中']);
  expect(await told([endfield, { game: 'arknights', task: '刷理智', done: 4, total: 6, stopping: true }])).toEqual(['终末地日常 1/3', '正在停下明日方舟日常']);
  expect(tipOf('dailies:endfield')).toEqual(['终末地日常 1/3', '信用商店']);
  expect(await told([])).toEqual([]);
});

it('tells the round or the break of the focus session, and a press on its mark adds five minutes', async () => {
  const h = await mountOver();
  const request = vi.spyOn(h.bridge.agentd, 'request').mockResolvedValue({ status: 200, body: { ok: true } } as never);
  const notice = vi.spyOn(h.bridge.desktop, 'notice');
  const t = Date.now() / 1000;
  const focus = { until: t + 12 * 60 - 30, round: 2, rounds: 4, resting: false };
  const says = async (now: DesktopPresence['focus']) => {
    await h.push.presence({ sampled_at: t, role: role(), focus: now });
    return [tipOf('focus'), tipOf('mood').at(-1)];
  };
  expect(await says(focus)).toEqual([['专注第 2/4 轮 │ 剩余 12 分钟'], '专注第 2/4 轮 │ 剩余 12 分钟']);
  expect(await says({ ...focus, resting: true })).toEqual([['第 2/4 轮后休息 │ 剩余 12 分钟'], '第 2/4 轮后休息 │ 剩余 12 分钟']);
  // The capsule says what the press does, only under the pointer.
  expect(screen.queryByText('+5 分钟')).toBeNull();
  tipOf('focus');
  screen.getByText('+5 分钟');
  await press(marks()[0]!);
  expect(request.mock.calls.filter(([method]) => method === 'POST')).toEqual([['POST', '/focus/extend', { minutes: 5 }, undefined]]);
  request.mockResolvedValue({ status: 409, body: { error: 'no_focus' } } as never);
  await press(marks()[0]!);
  expect(notice.mock.lastCall![0]).toMatch(/^操作失败/);
});

it('counts the minutes of the focus session down while its tip shows', async () => {
  vi.useFakeTimers();
  const h = await mountOver();
  const t = Date.now() / 1000;
  await h.push.presence({ sampled_at: t, role: role(), focus: { until: t + 90, round: 2, rounds: 4, resting: false } });
  expect(tipOf('focus')).toEqual(['专注第 2/4 轮 │ 剩余 2 分钟']);
  await act(async () => vi.advanceTimersByTime(45_000));
  expect(screen.getByRole('tooltip').textContent).toBe('专注第 2/4 轮 │ 剩余 1 分钟');
});

it('shows no tip on a mark that comes back after it went from under the pointer', async () => {
  const h = mount();
  const waits = (waiting: number) => h.push.state(state({ waiting }));
  await waits(1);
  tipOf('waiting');
  await waits(0);
  await waits(1);
  expect(document.querySelector('[data-item="waiting"]')).not.toBeNull();
  expect(screen.queryByRole('tooltip')).toBeNull();
});

it('tells that she speaks while no bubble shows it, but for her work', async () => {
  const h = await mountOver();
  await h.push.state(state({ dock: over, playback: { u1: 'playing' } }));
  await h.push.presence(body('sit'));
  expect(marks()).toEqual([]);
  await h.push.state(state({ dock: over, playback: { u1: 'playing' }, showBubble: false }));
  expect(marks()).toEqual(['说话中']);
  await h.push.presence(body('sit', 'running_tool', 'read'));
  expect(marks()).toEqual(['读取文件中']);
});

it('wears the thinking and the busy face over her mood while she works', async () => {
  const h = mount();
  for (const [presence, face] of [
    [body(null, 'thinking'), '思考中'], [body(null, 'running_tool', 'read'), '在处理任务：读取文件中'],
    [{ role: role({ state: 'background', background: [{ run_id: 'b', title: null, tool: null }] }) }, '在处理任务：后台执行中'], [body('tea'), '平静'], [body('sleep'), '睡眠中'],
  ] as const) {
    await h.push.presence(presence);
    expect(tipOf('mood')[0]).toBe(face);
  }
});

it('keeps the eye for a moment after a short glance, but not over work that starts', async () => {
  vi.useFakeTimers();
  const h = await mountOver();
  await h.push.presence(body('observe'));
  await h.push.presence(body(null));
  expect(marks()).toEqual(['观察屏幕']);
  await h.push.presence(body(null, 'thinking'));
  expect(marks()).toEqual(['思考中']);
  await h.push.presence(body(null));
  await act(async () => vi.advanceTimersByTime(1500));
  // A second glance has its own moment.
  await h.push.presence(body('observe'));
  await h.push.presence(body(null));
  await act(async () => vi.advanceTimersByTime(1500));
  expect(marks()).toEqual(['观察屏幕']);
  await act(async () => vi.advanceTimersByTime(500));
  expect(marks()).toEqual([]);
});

it('tells in the tip of her face her states that hold no icon', async () => {
  const h = await mountOver();
  const t = Date.now() / 1000;
  await h.push.presence({ sampled_at: t, role: { state: 'running_tool', tool: 'read', run_id: 'r1', since: t, background: [{ run_id: 'b', title: null, tool: null }], failed: [], body: { activity: null, mood: null, mood_why: null } },
    sessions: [{ id: 's1', status: 'done', own_app: false, updated_at: t }], focus: { until: t + 90, round: 1, rounds: 1, resting: false }, voice: { muted: true } });
  await h.push.state(state({ dock: over, quiet: true, gpuLoad: 'background' }));
  expect(marks()).toEqual(['读取文件中', '后台任务 1 个', '专注 剩余 2 分钟\n+5 分钟']);
  fireEvent.mouseEnter(document.querySelector('[data-item="mood"]')!);
  expect(Array.from(screen.getByRole('tooltip').children, (line) => line.textContent)).toEqual(
    ['在处理任务：读取文件中', '免打扰中', '已静音', '专注 剩余 2 分钟', '后台任务 1 个', '其他程序显卡占用较高，画面可能卡顿']);
});

/** The marks in reading order, her face as `face`, but for what fades out. */
const column = () => [...document.querySelectorAll('[data-item]')].filter((el) => !el.closest('[inert]')).map((el) => (el.getAttribute('data-item') === 'mood' ? 'face' : el.firstElementChild!.getAttribute('aria-label')));

it.each([
  ['always', ['face', '待处理 1 项'], ['生成动作中']],
  ['auto', ['待处理 1 项'], ['face', '生成动作中']],
] as const)('%s: what goes on comes with the pointer on her beside what was there, and fades out after it', async (showPresence, rest, row) => {
  vi.useFakeTimers();
  const h = mount();
  await h.push.presence({ role: role(), tasks: ['motion'] });
  await h.push.state(state({ showPresence, waiting: 1 }));
  expect(column()).toEqual(rest);
  await h.push.state(state({ showPresence, waiting: 1, dock: over }));
  // Out from the top mark: the others keep their place.
  expect(column()).toEqual([rest[0], ...row, ...rest.slice(1)]);
  await h.push.state(state({ showPresence, waiting: 1 }));
  expect(column()).toEqual(rest);
  expect(document.querySelectorAll('[inert] [data-item]').length).toBe(row.length);
  await act(async () => vi.advanceTimersByTime(1000));
  expect(document.querySelector('[inert]')).toBeNull();
});

it.each(['always', 'auto'] as const)('%s: shows without the pointer that she looks at the screen, and that she records', async (showPresence) => {
  const h = mount();
  await h.push.state(state({ showPresence }));
  await h.push.presence({ role: role(), tasks: ['look', 'motion'] });
  expect(marks()).toEqual(['识读屏幕中']);
  await h.push.presence({ ...body('observe'), tasks: [] });
  await h.push.cards({ id: 'voice-hint', kind: 'notice', variant: 'voice', at: 1, phase: 'listening', title: '正在录音' });
  expect(marks()).toEqual(['录音中', '观察屏幕']);
});

it('has one eye, from whatever she reads the screen with: what she just read first, then her tool, then a picture', async () => {
  const h = mount();
  await h.push.presence(body(null, 'running_tool', 'look'));
  expect(marks()).toEqual(['查看屏幕中']);
  await h.push.presence({ ...body('observe', 'running_tool', 'look'), tasks: ['look'] });
  expect(marks()).toEqual(['查看屏幕中']);
  await h.push.state(state({ dock: over }));
  expect(marks()).toEqual(['查看屏幕中']);
  await h.push.state(state({}));
  await h.push.cards({ id: 'look-1', kind: 'notice', variant: 'look', at: 1, title: '看了一眼屏幕' } as never);
  expect([marks(), tipOf('look')]).toEqual([['观察屏幕'], ['看了一眼屏幕']]);
});

it('marks nothing while her bubble shows all that waits, else the whole count, as the menu bar', async () => {
  const h = mount();
  await h.push.presence({});
  await h.push.state(state({ waiting: 1 }));
  await h.push.cards({ id: 'a1', kind: 'approval', at: 1, item: { id: 'a1' } } as never);
  expect(screen.queryByRole('button', { name: /待处理/ })).toBeNull();
  await h.push.state(state({ waiting: 2 }));
  screen.getByRole('button', { name: '待处理 2 项' });
});

it('says what brought her mood about, but not while she shows what she does instead', async () => {
  const h = mount();
  const says = async (activity: Role['body']['activity'], mood_why: Role['body']['mood_why']) => {
    await h.push.presence({ role: role({ body: { activity, mood: 'down', mood_why } }) });
    return tipOf('mood')[0];
  };
  expect(await says(null, 'failed')).toBe('有点低落：刚才有个任务失败了');
  expect(await says(null, null)).toBe('有点低落');
  expect(await says('sleep', 'failed')).toBe('睡眠中');
});

it('names each of her moods by its own word and face', async () => {
  const h = mount();
  const faces = new Set<string>();
  for (const [mood, says] of [['low', '低落'], ['down', '有点低落'], ['normal', '平静'], ['pleased', '心情不错'], ['happy', '开心'],
    ['delighted', '很开心'], ['lively', '来劲'], ['lazy', '懒洋洋']] as const) {
    await h.push.presence({ role: { state: 'idle', tool: null, run_id: null, since: null, background: [], failed: [], body: { activity: null, mood, mood_why: null } } });
    faces.add(screen.getByRole('img', { name: says }).querySelector('svg')!.innerHTML);
  }
  expect(faces.size).toBe(8);
});

const doing = (state: string) => ({ state, tool: null, run_id: 'r1', since: 1, background: [], failed: [], body: { activity: null, mood: null, mood_why: null } });
it.each<[string, DesktopPresence, number, string]>([
  ['an error', { role: { ...doing('error'), failed: [{ run_id: 'r1', job_id: null, at: 1, code: 'network', error: 'network' }] } }, 0, '出错'],
  ['an approval', { role: doing('awaiting_approval') }, 1, '待处理 1 项'],
])('%s is on its icon alone, not on her face too', async (_, presence, waiting, icon) => {
  const h = mount();
  await h.push.presence(presence);
  await h.push.state(state({ waiting }));
  screen.getByRole('button', { name: icon });
  screen.getByRole('img', { name: '平静' });
});

it('a reminder her bubble shows is not marked again; one put away or folded is', async () => {
  const h = mount();
  const due = (id: string) => ({ id, at: 1, state: 'due' as const });
  await h.push.presence({ pending: pendingOf({ reminders: [due('a'), due('b')] }) });
  const card = (ids: string[], collapsed = false, at = 1) => ({ id: `rem-${at}`, kind: 'notice', variant: 'reminder', at, title: '喝水', collapsed, timed_revisions: Object.fromEntries(ids.map((id) => [id, 1])) }) as never;
  const icon = () => screen.queryByRole('button', { name: /^提醒/ })?.getAttribute('aria-label');
  expect(icon()).toBe('提醒 2 条');
  await h.push.cards(card(['a', 'b']));
  expect(icon()).toBeUndefined();
  await h.push.cards(card(['a', 'seen']));
  expect(icon()).toBe('提醒 1 条');
  await h.push.cards(card(['a', 'b'], true));
  expect(icon()).toBe('提醒 2 条');
  // The bubble shows the newest reminder card alone, and none under an approval or a dropped file.
  await h.push.cards(card(['a']), card(['b'], false, 2));
  expect(icon()).toBe('提醒 1 条');
  await h.push.cards(card(['a', 'b']), { id: 'a1', kind: 'approval', at: 2, item: { id: 'a1' } } as never);
  expect(icon()).toBe('提醒 2 条');
  await h.push.cards(card(['a', 'b']), { id: 'd1', kind: 'notice', variant: 'drop', at: 2, title: '', items: [] } as never);
  expect(icon()).toBe('提醒 2 条');
});

it('lights the eye for a moment when she reads the screen once', async () => {
  const h = mount();
  await h.push.presence({});
  await h.push.cards({ id: 'look-1', kind: 'notice', variant: 'look', at: 1, title: '看了一眼屏幕' } as never);
  screen.getByRole('img', { name: '观察屏幕' });
  expect(tipOf('look')).toEqual(['看了一眼屏幕']);
});

it('marks a picture she reads by what it is, with no receipt to tell', async () => {
  const h = mount();
  await h.push.presence({ role: role(), tasks: ['look'] });
  expect([marks(), tipOf('look')]).toEqual([['识读屏幕中'], ['识读屏幕中']]);
});

it('shows while the screen is shared with her, and when that waits for the user', async () => {
  const h = mount();
  await h.push.presence({});
  const live = { on: true, scope: 'display', phase: 'sharing', receiving: true, pending: 0, ended: null } as const;
  await h.push.state(state({ live }));
  screen.getByRole('button', { name: '整个屏幕 │ 正在协作' });
  await h.push.state(state({ live: { ...live, pending: 1 }, waiting: 1 }));
  screen.getByText('等待确认');
});

describe('an error', () => {
  const error = (h: ReturnType<typeof mount>) => {
    const action = vi.spyOn(h.bridge.desktop, 'action').mockResolvedValue();
    return { open: async () => (await press('出错'), h.openMain.mock.lastCall?.[0]), action };
  };
  /** Past the bubble's own time for an error line. */
  const fade = () => act(async () => vi.advanceTimersByTime(10_000));

  const role = (failed: NonNullable<DesktopPresence['role']>['failed']): DesktopPresence => ({ role: { state: 'idle', tool: null, run_id: null, since: null, background: [], failed, body: { activity: null, mood: null, mood_why: null } } });
  const run = { run_id: 'r1', job_id: null, at: 1, code: 'quota_exhausted', error: 'agent_run_failed' };

  it.each([
    ['a session', { sessions: [{ id: 'claude:s1', status: 'error', own_app: false, updated_at: 1 }] }, /会话/, /^\/tasks\?tab=sessions&sel=claude%3As1/],
    ['a session of hers', { sessions: [{ id: 'own:s1', status: 'error', own_app: true, updated_at: 1 }] }, /会话/, /^\/tasks\?sel=own%3As1/],
    ['a turn of hers', role([run]), /额度|用量/, /^\/diag\?.*turn=r1/],
    ['a background job', role([{ ...run, job_id: 'j1' }]), /额度|用量/, /^\/tasks\?.*sel=j1/],
    ['a turn whose cause no table knows', role([{ ...run, code: 'unknown', error: 'odd' }]), /没有回复完/, /^\/diag\?.*turn=r1/],
  ] satisfies [string, DesktopPresence, RegExp, RegExp][])('of %s says why and opens where it can be read', async (_, presence, why, route) => {
    const h = mount();
    const { open, action } = error(h);
    await h.push.presence(presence);
    fireEvent.mouseEnter(screen.getByRole('button', { name: '出错' }).closest('[data-item]')!);
    expect(screen.getByRole('tooltip').textContent).toMatch(why);
    expect(await open()).toMatch(route);
    expect(action).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: '出错' })).toBeNull();
  });

  it('opened leaves the others marked, each until it is opened itself', async () => {
    const h = mount();
    const { open } = error(h);
    await h.push.presence(role([run, { ...run, run_id: 'r2' }]));
    expect(await open()).toMatch(/turn=r1/);
    expect(await open()).toMatch(/turn=r2/);
    expect(screen.queryByRole('button', { name: '出错' })).toBeNull();
  });

  it('of her reply opens that turn, and goes once a later reply works', async () => {
    vi.useFakeTimers();
    const h = mount();
    const { open } = error(h);
    await h.push.presence({});
    const fail = async (id: string) => {
      await h.push.line(id, '', { final: true, error: 'timeout' });
      await fade();
      await fade();
    };
    await fail('u1');
    expect(await open()).toBe('/chat?turn=u1');
    await fail('u2');
    screen.getByRole('button', { name: '出错' });
    await h.push.line('u3', '好了。', { final: true });
    await fade();
    await fade();
    expect(screen.queryByRole('button', { name: '出错' })).toBeNull();
  });
});

it('shows no mark while she dances, and what still waits after it', async () => {
  const h = mount();
  await h.push.state(state({ waiting: 1 }));
  await h.push.presence(body('tea'));
  await h.push.state(state({ waiting: 1, performing: true }));
  expect([screen.queryByRole('button'), screen.queryByRole('img')]).toEqual([null, null]);
  await h.push.state(state({ waiting: 1 }));
  screen.getByRole('button', { name: '待处理 1 项' });
});
