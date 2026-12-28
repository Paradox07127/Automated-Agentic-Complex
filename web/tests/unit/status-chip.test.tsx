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

function mount() {
  const h = desktopHarness('#/chip');
  render(<ChipRoot />);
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

it('shows while she records and while she watches the desktop', async () => {
  const h = mount();
  await h.push.presence({ observation: { active: true } });
  await h.push.cards({ id: 'voice-hint', kind: 'notice', variant: 'voice', at: 1, phase: 'listening', title: '正在录音' });
  screen.getByRole('img', { name: '录音中' });
  screen.getByRole('img', { name: '观察桌面' });
});

it('leaves what she does and her other states to her face, whose tip tells them all', async () => {
  const h = mount();
  const t = Date.now() / 1000;
  await h.push.presence({ sampled_at: t, role: { state: 'running_tool', tool: 'read', run_id: 'r1', since: t, background: [{ run_id: 'b', title: null }], failed: [], body: { activity: null, mood: null } },
    sessions: [{ id: 's1', status: 'done', own_app: false, updated_at: t }], focus: { until: t + 90 }, voice: { muted: true } });
  await h.push.state(state({ quiet: true, gpuLoad: 'background' }));
  expect(screen.getAllByRole('img')).toHaveLength(1);
  fireEvent.mouseEnter(screen.getByRole('img').closest('[data-item]')!);
  expect(Array.from(screen.getByRole('tooltip').children, (line) => line.textContent)).toEqual(
    ['在处理任务：读取文件中', '免打扰中', '已静音', '专注 剩余 2 分钟', '后台任务 1 个', '其他程序显卡占用较高，画面可能卡顿']);
});

it('with 有事才显示 draws nothing until something needs the user, then only its mark', async () => {
  const h = mount();
  await h.push.state(state({ showPresence: 'auto' }));
  await h.push.presence({ observation: { active: true } });
  expect([screen.queryByRole('button'), screen.queryByRole('img')]).toEqual([null, null]);
  await h.push.state(state({ showPresence: 'auto', waiting: 1 }));
  screen.getByRole('button', { name: '待处理 1 项' });
  expect(screen.queryByRole('img')).toBeNull();
});

it('keeps the marks, and only them, while her hover buttons are open', async () => {
  const h = mount();
  await h.push.presence({ observation: { active: true } });
  await h.push.state(state({ waiting: 1, dock: { open: true, side: 'right', compact: false } }));
  screen.getByRole('button', { name: '待处理 1 项' });
  screen.getByRole('img', { name: '观察桌面' });
  expect(screen.queryByRole('img', { name: '平静' })).toBeNull();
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

it('names each of her moods by its own word and face', async () => {
  const h = mount();
  const faces = new Set<string>();
  for (const [mood, says] of [['low', '低落'], ['down', '有点低落'], ['normal', '平静'], ['pleased', '心情不错'], ['happy', '开心'],
    ['delighted', '很开心'], ['lively', '来劲'], ['lazy', '懒洋洋']] as const) {
    await h.push.presence({ role: { state: 'idle', tool: null, run_id: null, since: null, background: [], failed: [], body: { activity: 'relax', mood } } });
    faces.add(screen.getByRole('img', { name: says }).querySelector('svg')!.innerHTML);
  }
  expect(faces.size).toBe(8);
});

const doing = (state: string) => ({ state, tool: null, run_id: 'r1', since: 1, background: [], failed: [], body: { activity: null, mood: null } });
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
  screen.getByRole('img', { name: '观察桌面' });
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

  const role = (failed: NonNullable<DesktopPresence['role']>['failed']): DesktopPresence => ({ role: { state: 'idle', tool: null, run_id: null, since: null, background: [], failed, body: { activity: null, mood: null } } });
  const run = { run_id: 'r1', job_id: null, at: 1, code: 'quota_exhausted', error: 'agent_run_failed' };

  it.each([
    ['a session', { sessions: [{ id: 's1', status: 'error', own_app: false, updated_at: 1 }], agent: { state: 'failed', since: 1 } }, /会话/, /^\/tasks\?.*sel=s1/],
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
  await h.push.presence({ observation: { active: true } });
  await h.push.state(state({ waiting: 1, performing: true }));
  expect([screen.queryByRole('button'), screen.queryByRole('img')]).toEqual([null, null]);
  await h.push.state(state({ waiting: 1 }));
  screen.getByRole('button', { name: '待处理 1 项' });
});
