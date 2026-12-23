// 每日简报 as the user opens it, over the fake bridge.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { getBridge } from '../../src/bridge';
import { appNow } from '../../src/bridge/clock';
import { createQueryClient } from '../../src/data/queryClient';
import { dayKey, type PendingItem } from '../../src/domain';
import type { WireBriefError } from '../../src/domain/wire';
import type { BriefDay } from '../../src/pages/overview/briefDay';
import { ErrorSheet } from '../../src/pages/overview/ErrorSheet';
import { dayEvents } from '../../src/pages/overview/events';
import { OverviewGate } from '../../src/pages/overview/Gate';
import { readConvs, type DayConv } from '../../src/pages/overview/loadBrief';
import { dayStart, shift } from '../../src/pages/overview/stats';
import { setDevMode } from '../../src/shell/devMode';
import { pluginKey } from '../../src/shell/plugins';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset, setPlugins } from './plugins';

const T = { timeout: 3000 };
const today = () => dayKey(appNow());

beforeEach(() => {
  pluginsReset();
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  pluginsReset();
  localStorage.clear();
  window.location.hash = '';
});

function mount(search = '', client = createQueryClient()) {
  const root = createRootRoute({ component: OverviewGate });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
      <ToastHost />
    </QueryClientProvider>,
  );
  return router;
}

/** agentd's replies, with the ones `over` answers itself replaced. */
function serve(over: (path: string) => unknown) {
  const bridge = getBridge();
  const real = bridge.agentd.request.bind(bridge.agentd);
  vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => (over(path) ?? (await real(method, path, body))) as never);
}

const events = () => screen.findByRole('region', { name: '这一天发生的事' }, T);

it('opens with 屏幕感知 off: the hour bars are her minutes, and 应用 says what turns it on', async () => {
  setPlugins(Object.fromEntries(PLUGINS.map((p) => [pluginKey(p.id), p.id === 'daily_brief'])));
  window.location.hash = '#/overview?sw=voice';
  mount();
  await screen.findByRole('table', { name: '角色每小时在桌面（分钟）' }, T);
  fireEvent.click(screen.getByRole('radio', { name: '应用' }));
  expect(await screen.findByRole('button', { name: '开启屏幕感知' })).toBeTruthy();
});

it.each([
  ['the count of today', '', { used: 12, limit: 200 }, true],
  ['nothing while no count is kept', '', null, false],
  ['nothing on another day', '&date=yesterday', { used: 12, limit: 200 }, false],
])('应用 shows %s of screenshots', async (_, search, screenshots, shown) => {
  pluginsOn();
  const state = (await getBridge().agentd.request('GET', '/diag/state')) as { status: number; body: { budget: object } };
  serve((path) => (path === '/diag/state' ? { ...state, body: { ...state.body, budget: { ...state.body.budget, screenshots } } } : undefined));
  mount(`&tab=tm${search.replace('yesterday', shift(today(), -1))}`);
  const apps = await screen.findByRole('radio', { name: '应用' }, T);
  await waitFor(() => expect(apps.getAttribute('aria-checked')).toBe('true'));
  if (shown) await screen.findByText('今日截图 12 / 200 次', {}, T);
  else await act(async () => new Promise((r) => setTimeout(r, 50)));
  expect(screen.queryByText(/今日截图/) != null).toBe(shown);
});

it.each([
  ['/agent/snapshot', '未能读取任务与待处理请求，部分事件可能未显示。'],
  ['/conversations', '未能读取对话记录，这一天的对话可能未显示。'],
])('says so when %s cannot be read, and offers to read again', async (failing, said) => {
  pluginsOn();
  serve((p) => (p.split('?')[0] === failing ? { status: 500, body: { error: 'internal' } } : null));
  mount();
  const list = await events();
  expect(await within(list).findByText(said, undefined, T)).toBeTruthy();
  expect(within(list).getByRole('button', { name: '重新读取' })).toBeTruthy();
});

it('keeps the note and its key while the conversations that never came are read again', async () => {
  pluginsOn();
  let reads = 0;
  serve((p) => (p !== '/conversations' ? null : ++reads === 1 ? { status: 500, body: { error: 'internal' } } : new Promise(() => {})));
  mount();
  const list = await events();
  const said = '未能读取对话记录，这一天的对话可能未显示。';
  fireEvent.click((await within(list).findByText(said, undefined, T)).parentElement!.querySelector('button')!);
  await waitFor(() => expect(reads).toBe(2), T);
  await act(async () => {});
  expect(within(list).getByText(said)).toBeTruthy();
  expect(within(list).getByRole('button', { name: '重新读取' })).toBeTruthy();
});

it('draws no cached conversation once 对话 is off', async () => {
  setPlugins(Object.fromEntries(PLUGINS.map((p) => [pluginKey(p.id), p.id !== 'light_ai' && p.id !== 'harness_bridge'])));
  const conv: DayConv = { id: 'conv-old', title: '缓存里的对话', turns: [new Date(dayStart(today())).setHours(12)] };
  const client = createQueryClient();
  client.setQueryData(['overview', 'convs', today()], [conv]);
  mount('', client);
  expect(within(await events()).queryByText('缓存里的对话')).toBeNull();
});

it('reads the turns of a day from every page of a conversation that went on the day after', async () => {
  const day = shift(today(), -3);
  const at = (date: string, h: number, m = 0) => new Date(dayStart(date)).setHours(h, m) / 1000;
  const next = shift(day, 1);
  const turn = (id: number, started_at: number) => ({ id, started_at, ended_at: started_at + 30, reply: 'ok' });
  serve((path) => {
    if (path === '/conversations') return { status: 200, body: { conversations: [{ id: 'c1', title: 't', archived: false, created_at: at(day, 8), updated_at: at(next, 10) }] } };
    if (path === '/conversations/c1/turns') return { status: 200, body: { turns: [turn(2, at(day, 9, 30)), turn(3, at(next, 10))], before: 2 } };
    return { status: 200, body: { turns: [turn(1, at(day, 9))], before: null } };
  });
  const [conv] = await readConvs(day);
  expect(conv!.turns!.toSorted()).toEqual([at(day, 9) * 1000, at(day, 9, 30) * 1000]);
});

it('says the backend is coming back, leads to 诊断 once it failed, and goes on by itself when it is back', async () => {
  pluginsOn();
  const bridge = getBridge();
  const up = await bridge.app.runtime();
  const snap = { ...up, agentd_connection: 'offline' as const };
  vi.spyOn(bridge.app, 'runtime').mockResolvedValue(snap);
  const listeners = new Set<(s: typeof up) => void>();
  vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => (listeners.add(cb), cb(snap), () => listeners.delete(cb)));
  const push = (s: typeof up) => listeners.forEach((cb) => cb(s));
  mount();
  await screen.findByText('后台服务正在恢复', undefined, T);
  const kept = document.querySelector('[data-stub="PowerState"]')!.lastElementChild!;
  expect(screen.queryByRole('button', { name: '打开诊断' })).toBeNull();
  act(() => push({ ...snap, processes: { ...snap.processes, agentd: { ...snap.processes.agentd, state: 'failed' } } }));
  expect(screen.getByText('后台服务没有恢复')).toBeTruthy();
  expect(screen.getByRole('button', { name: '打开诊断' })).toBeTruthy();
  const again = screen.getAllByRole('button', { name: '重新读取' })[0]!;
  fireEvent.click(again);
  expect(again.getAttribute('aria-busy')).toBe('true');
  expect(await screen.findByText(/^未能刷新：后台服务未响应/)).toBeTruthy();
  act(() => push(up));
  expect(screen.queryByText('后台服务没有恢复')).toBeNull();
  expect(kept.isConnected).toBe(true);
});

it('closing a linked episode drops ep from the address, so a step to another day does not open it again', async () => {
  pluginsOn();
  const router = mount('&ep=ep-1');
  const sheet = await screen.findByRole('dialog', undefined, T);
  fireEvent.click(within(sheet).getByRole('button', { name: '关闭' }));
  await waitFor(() => expect(new URLSearchParams(router.state.location.searchStr).has('ep')).toBe(false));
  // The header's day keys are drawn in the shell's slot, which this mount has not; they change the address the same way.
  const day = shift(today(), -1);
  await act(() => router.navigate({ to: '/', search: (prev: Record<string, unknown>) => ({ ...prev, date: day }), replace: true }));
  await waitFor(() => expect(document.querySelector('[data-date]')?.getAttribute('data-date')).toBe(day));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('shows the observation brief she wrote about the day before', async () => {
  pluginsOn();
  mount();
  expect(await screen.findByText('在改预算报告', undefined, T)).toBeTruthy();
});

const readDay = async () => (await getBridge().agentd.request<BriefDay>('GET', `/brief/day?date=${today()}`)).body!;
const eventsOf = (day: BriefDay, pending: PendingItem[], dev = false) => dayEvents({ day, done: [], pending, convs: [], dev });

it('marks a dangerous approval, and a question that asks for one, as approvals', async () => {
  const approval = { kind: 'approval', id: 'a-1', task_id: null, title: 'rm -rf build', source: 'Codex', since: appNow(), generation: 1, approval_kind: 'tool', dangerous: true };
  const list = eventsOf(await readDay(), [approval, { ...approval, id: 'q-1', kind: 'question', interaction_kind: 'approval', dangerous: false }] as unknown as PendingItem[]);
  const [danger, question] = ['ask:a-1', 'ask:q-1'].map((key) => list.find((e) => e.key === key)!);
  expect(danger!.tone).toBe('err');
  expect(danger!.note).toContain('危险');
  expect(question!.who).toBe('待批准');
});

it('shows a raw error reason only in 开发者模式', async () => {
  const err: WireBriefError = { kind: 'session', id: 's1', at: appNow() / 1000, title: null, reason: 'Traceback: KeyError boom', task_id: null, run_id: null, turn_id: null, trace_id: null, session_id: 's1' };
  const day = { ...(await readDay()), errors: [err] };
  for (const dev of [false, true]) {
    setDevMode(dev);
    render(<ErrorSheet errors={[err]} isToday go={() => {}} onClose={() => {}} />);
    expect(document.body.textContent!.includes('boom')).toBe(dev);
    expect(eventsOf(day, [], dev).find((e) => e.kind === 'err')!.note.includes('boom')).toBe(dev);
    cleanup();
  }
});

it('says why a report could not be written', () => {
  const err: WireBriefError = { kind: 'run', id: 'r1', at: appNow() / 1000, title: null, reason: 'invalid_semantic_json', task_id: null, run_id: 'r1', turn_id: null, trace_id: null, session_id: null };
  render(<ErrorSheet errors={[err]} isToday go={() => {}} onClose={() => {}} />);
  expect(document.body.textContent).toContain('模型返回的内容无法识别');
});
