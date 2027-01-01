import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import type { AgentdResponse } from '../../src/bridge/protocol';
import { FACTS_KEY, type MemoryView } from '../../src/data/memory';
import { createQueryClient } from '../../src/data/queryClient';
import { rereadOnCharacterSwitch } from '../../src/data/characterSwitch';
import { RUNTIME_QUERY } from '../../src/data/runtime';
import { pick, TASKS, WIRE_WORK } from '../../src/mock/fixtures';
import { T1, T2, T3, T4, T8 } from '../../src/mock/fixtures/ids';
import { WIRE_FACTS } from '../../src/mock/fixtures/wire/memory';
import { pluginsBody, STAGED_PLUGIN } from '../../src/mock/plugins';
import { runtime } from '../../src/mock/runtime';
import { GuideActions } from '../../src/features/message/GuideActions';
import { CmdPalette, stopTask } from '../../src/shell/CmdPalette';
import type { PluginFlipRequest } from '../../src/shell/CmdPalette.data';
import i18next from '../../src/i18n';
import { setDevMode } from '../../src/shell/devMode';
import { labelOf } from '../../src/pages/settings/registry';
import { FlipHost } from '../../src/pages/settings/FlipHost';
import { visibleRoutes } from '../../src/shell/registry';
import { toast as pushToast } from '../../src/shell/toast';
import { state } from './desktopHarness';
import { pluginsOn, pluginsReset, setPlugins } from './plugins';
import { WithQuery } from './withQuery';
// Loaded here, not inside a test: a cold load on a busy machine outlasts the wait of the first test that needs it.
import '../../src/features/codex/data';
import '../../src/locales/en';
import '../../src/locales/ja';

vi.mock('../../src/shell/toast', async (original) => ({ ...(await original<typeof import('../../src/shell/toast')>()), toast: vi.fn() }));

beforeEach(() => {
  pluginsOn();
  vi.mocked(pushToast).mockClear();
});
afterEach(() => {
  cleanup();
  pluginsReset();
  vi.restoreAllMocks();
  window.location.hash = '';
});

/** agentd's requests, `answer` first; null leaves one to the fake agentd. */
function serve(answer: (method: string, path: string) => AgentdResponse<unknown> | null = () => null) {
  const real = getBridge().agentd.request.bind(getBridge().agentd);
  return vi.spyOn(getBridge().agentd, 'request').mockImplementation(async (method, path, body, headers) => (answer(method, path) as never) ?? real(method, path, body, headers));
}
const posts = (spy: ReturnType<typeof serve>, to: string) => spy.mock.calls.filter(([m, p]) => m === 'POST' && p === to);
const lastToast = () => vi.mocked(pushToast).mock.calls.at(-1);

function Palette({ onClose }: { onClose: () => void }) {
  const [flip, setFlip] = useState<PluginFlipRequest | null>(null);
  return <><CmdPalette routes={visibleRoutes(true)} onClose={onClose} onFlip={setFlip} />{flip && <FlipHost request={flip} />}</>;
}
function mount(query = '') {
  const onClose = vi.fn();
  render(<Palette onClose={onClose} />, { wrapper: WithQuery });
  const input = screen.getByRole('combobox');
  if (query) fireEvent.change(input, { target: { value: query } });
  return { input, onClose };
}
const choose = async (name: RegExp) => act(async () => fireEvent.click(await screen.findByRole('option', { name })));

const t1 = pick(TASKS, T1);

it.each([
  ['a job', T3],
  ['a chat’s task', 'character-run-77a2'],
  ['a coding session', T2],
  ['a dispatch', T8],
])('stopping %s stops that one and says so', async (_, id) => {
  const spy = serve((m) => (m === 'POST' ? { status: 202, body: { id, stopped: true } } : null));
  await stopTask({ ...t1, id });
  expect(spy.mock.calls.filter(([m]) => m === 'POST').map(([, p]) => p)).toEqual([`/work/${id}/stop`]);
  expect(lastToast()?.[0]).toBe(`已停止「${t1.title}」`);
});

it('opened again it lists work begun since', async () => {
  const client = createQueryClient();
  let rows: typeof WIRE_WORK = [];
  serve((_, p) => (p.startsWith('/work?') ? { status: 200, body: { work: rows, next_cursor: null } } : null));
  const open = () => render(<QueryClientProvider client={client}><Palette onClose={() => {}} /></QueryClientProvider>);
  const running = pick(WIRE_WORK, T3);
  open();
  await waitFor(() => expect(client.isFetching()).toBe(0));
  cleanup();
  rows = [running];
  open();
  fireEvent.change(screen.getByRole('combobox'), { target: { value: '停止' } });
  expect(await screen.findByRole('option', { name: new RegExp(running.title) })).toBeTruthy();
});

it('a stop that did not happen does not read 已停止, and 重试 asks for it again', async () => {
  await stopTask(pick(TASKS, T4));
  expect(lastToast()?.[0]).toBe('该任务已结束，无需停止');
  const spy = serve((m) => (m === 'POST' ? { status: 0, body: null, error: { code: 'offline' } } : null));
  await stopTask({ ...t1, id: T3 });
  expect(lastToast()?.[0]).toBe('停止失败：后台服务未运行');
  await act(async () => lastToast()![1]!.action!.onClick!());
  expect(posts(spy, `/work/${T3}/stop`)).toHaveLength(2);
});

it('while the saved settings are not read, a plug-in switch saves nothing', async () => {
  vi.spyOn(getBridge().settings, 'read').mockReturnValue(new Promise(() => {}));
  const save = vi.spyOn(getBridge().settings, 'save');
  mount('语音');
  await choose(/尚未读取设置/);
  expect(save).not.toHaveBeenCalled();
});

it('a plug-in switched in ⌘K is saved at once, and 撤销 puts it back', async () => {
  await getBridge().settings.save({ 'plugins.dance': true });
  const save = vi.spyOn(getBridge().settings, 'save');
  mount('舞蹈');
  await choose(/^关闭 舞蹈/);
  await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'plugins.dance': false }));
  await waitFor(() => expect(lastToast()?.[1]?.action?.label).toBe('撤销'));
  await act(async () => lastToast()![1]!.action!.onClick!());
  expect(save).toHaveBeenLastCalledWith({ 'plugins.dance': true });
});

it.each([['屏幕感知', 'screen_awareness'], ['智能体会话', 'coding_sessions']])('关闭 %s asks about the records it made before it saves', async (name, id) => {
  await getBridge().settings.save({ [`plugins.${id}`]: true, ...(id === 'coding_sessions' && { agent_sessions: true }) });
  const save = vi.spyOn(getBridge().settings, 'save');
  mount(name);
  await choose(new RegExp(`^关闭 ${name}`));
  const cancel = await screen.findByRole('button', { name: '取消' });
  await act(async () => fireEvent.click(cancel));
  expect(save).not.toHaveBeenCalled();
});

/** The card's switches as [name, on]. */
const asked = async () => within(await screen.findByRole('dialog', { name: /^开启/ })).getAllByRole('switch').map((s) => [s.getAttribute('aria-label'), s.getAttribute('aria-checked')]);
const press = (name: string) => act(async () => void fireEvent.click(within(screen.getByRole('dialog', { name: /^开启/ })).getByRole('button', { name })));
const READ = [['读取屏幕文字', 'true'], ['读取我打的字', 'false'], ['后台截图', 'false']];

it.each([['取消', []], ['开启', [[{ 'plugins.screen_awareness': true, wintext: true, typing: false, bgshot: false }]]]])('开启 屏幕感知 asks once what it may read, and %s saves only what it says', async (key, saves) => {
  await getBridge().settings.save({ 'plugins.screen_awareness': false, wintext: false });
  const save = vi.spyOn(getBridge().settings, 'save');
  mount('屏幕感知');
  await choose(/^开启 屏幕感知/);
  expect(await asked()).toEqual(READ);
  expect(save).not.toHaveBeenCalled();
  await press(key);
  expect(save.mock.calls).toEqual(saves);
  if (!saves.length) return;
  await waitFor(() => expect(lastToast()?.[1]?.action?.label).toBe('撤销'));
  await act(async () => lastToast()![1]!.action!.onClick!());
  expect(await screen.findByRole('alertdialog', { name: '关闭「读取屏幕文字」并删除已收集的内容？' })).toBeTruthy();
  expect(save).toHaveBeenCalledTimes(1);
});

it('a reading still on from before is shown on, and only one the user turns off here asks before what it kept goes', async () => {
  await getBridge().settings.save({ 'plugins.screen_awareness': false, wintext: false, typing: true, bgshot: true });
  const save = vi.spyOn(getBridge().settings, 'save');
  mount('屏幕感知');
  await choose(/^开启 屏幕感知/);
  expect(await asked()).toEqual([['读取屏幕文字', 'true'], ['读取我打的字', 'true'], ['后台截图', 'true']]);
  await act(async () => void fireEvent.click(screen.getByRole('switch', { name: '后台截图' })));
  await press('开启');
  const drop = await screen.findByRole('alertdialog', { name: '关闭「后台截图」并删除已收集的内容？' });
  expect(save).not.toHaveBeenCalled();
  await act(async () => void fireEvent.click(within(drop).getByRole('button', { name: '关闭并删除' })));
  expect(save.mock.calls).toEqual([[{ 'plugins.screen_awareness': true, wintext: true, typing: true, bgshot: false }]]);
});

it('a reading not answered for yet stays so when it is left off, and nothing is deleted', async () => {
  await getBridge().settings.save({ 'plugins.screen_awareness': false, wintext: null, typing: false, bgshot: null });
  const save = vi.spyOn(getBridge().settings, 'save');
  const mark = vi.spyOn(getBridge().guide, 'mark').mockResolvedValue({ seen: ['screen-text'] });
  mount('屏幕感知');
  await choose(/^开启 屏幕感知/);
  await asked();
  await press('开启');
  expect(save.mock.calls).toEqual([[{ 'plugins.screen_awareness': true, wintext: true, typing: false }]]);
  expect(mark.mock.calls).toEqual([['screen-text']]);
});

it.each([['读取屏幕文字', [false, false, false]], ['读取我打的字', [true, true, false]], ['后台截图', [true, false, true]]])('%s is picked by itself', async (name, [wintext, typing, bgshot]) => {
  await getBridge().settings.save({ 'plugins.screen_awareness': false, wintext: false, typing: false, bgshot: false });
  const save = vi.spyOn(getBridge().settings, 'save');
  mount('屏幕感知');
  await choose(/^开启 屏幕感知/);
  await act(async () => void fireEvent.click(await screen.findByRole('switch', { name })));
  await press('开启');
  expect(save.mock.calls).toEqual([[{ 'plugins.screen_awareness': true, wintext, typing, bgshot }]]);
});

it.each([['屏幕识读', 'screen_reading'], ['电脑操作', 'computer_use']])('开启 %s asks for screenshots, without which many windows cannot be read, unless they are on', async (name, id) => {
  await getBridge().settings.save({ shot: false, [`plugins.${id}`]: false });
  const save = vi.spyOn(getBridge().settings, 'save');
  mount(name);
  await choose(new RegExp(`^开启 ${name}`));
  expect(await asked()).toEqual([['附带截图', 'false']]);
  await press('取消');
  expect(save).not.toHaveBeenCalled();
  cleanup();
  await getBridge().settings.save({ shot: true });
  save.mockClear();
  mount(name);
  await choose(new RegExp(`^开启 ${name}`));
  await waitFor(() => expect(save.mock.calls).toEqual([[{ [`plugins.${id}`]: true }]]));
  expect(screen.queryByRole('dialog', { name: /^开启/ })).toBeNull();
});

describe('after an update that made one text switch of several, where only some were on', () => {
  /** open: the switches the user has not answered for yet. */
  const ask = async (open: Record<string, null> = { wintext: null }) => {
    const { settings } = getBridge();
    await settings.save({ wintext: false, bgshot: false, ...open });
    const save = vi.spyOn(settings, 'save');
    render(<QueryClientProvider client={createQueryClient()}><FlipHost request="text" /></QueryClientProvider>);
    return { save, card: await screen.findByRole('dialog', { name: '窗口文字、网页正文和操作记录合并成了一个开关' }) };
  };
  const press = (card: HTMLElement, name: string) => act(async () => void fireEvent.click(within(card).getByRole('button', { name })));
  const flip = (card: HTMLElement, name: string) => act(async () => void fireEvent.click(within(card).getByRole('switch', { name })));
  const off = (card: HTMLElement) => within(card).getAllByRole('switch').map((s) => [s.getAttribute('aria-label'), s.getAttribute('aria-checked')]);

  it('a yes saves it on; a no deletes what the earlier switches kept, after the confirm', async () => {
    const yes = await ask();
    await flip(yes.card, '读取屏幕文字');
    await press(yes.card, '确定');
    expect(yes.save.mock.calls).toEqual([[{ wintext: true }]]);
    cleanup();
    vi.restoreAllMocks();
    const no = await ask();
    await press(no.card, '确定');
    expect(no.save).not.toHaveBeenCalled();
    expect((await getBridge().guide.state()).seen).not.toContain('screen-text');
    await press(await screen.findByRole('alertdialog', { name: '关闭「读取屏幕文字」并删除已收集的内容？' }), '关闭并删除');
    expect(no.save.mock.calls).toEqual([[{ wintext: false }]]);
  });

  it('a no taken back at the confirm leaves it to be asked again', async () => {
    const { save, card } = await ask();
    await press(card, '确定');
    await press(await screen.findByRole('alertdialog', { name: '关闭「读取屏幕文字」并删除已收集的内容？' }), '取消');
    expect(save).not.toHaveBeenCalled();
    expect((await getBridge().guide.state()).seen).not.toContain('screen-text');
  });

  it('who had background screenshots on is asked about them too, and either is picked by itself', async () => {
    const { save, card } = await ask({ wintext: null, bgshot: null });
    expect(off(card)).toEqual([['读取屏幕文字', 'false'], ['后台截图', 'false']]);
    await flip(card, '后台截图');
    await press(card, '确定');
    await press(await screen.findByRole('alertdialog', { name: '关闭「读取屏幕文字」并删除已收集的内容？' }), '关闭并删除');
    expect(save.mock.calls).toEqual([[{ wintext: false, bgshot: true }]]);
  });

  it('it starts off, says that reading has stopped, and a cancel saves nothing and is not asked again', async () => {
    const { save, card } = await ask();
    expect(off(card)).toEqual([['读取屏幕文字', 'false']]);
    expect(card.textContent).toContain('现在已停止读取；取消会留着旧内容');
    await press(card, '取消');
    expect(save).not.toHaveBeenCalled();
    cleanup();
    render(<QueryClientProvider client={createQueryClient()}><FlipHost request="text" /></QueryClientProvider>);
    await act(async () => void (await new Promise((r) => setTimeout(r, 50))));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

it.each(['zh-Hans', 'en', 'ja'])('a setting is found by its name in %s and opens its row', async (lang) => {
  await i18next.changeLanguage(lang);
  try {
    mount(labelOf('uiZoom'));
    await choose(new RegExp(`^${labelOf('uiZoom')}`));
    await waitFor(() => expect(window.location.hash).toMatch(/settings\?.*item=uiZoom/));
  } finally {
    await i18next.changeLanguage('zh-Hans');
  }
});

it('⌘K lists a developer setting only in 开发者模式', async () => {
  setDevMode(false);
  mount(labelOf('logdir'));
  await screen.findByRole('option', { name: /^派一个任务/ });
  expect(screen.queryByRole('option', { name: new RegExp(`^${labelOf('logdir')}`) })).toBeNull();
});

it('search follows the engine in use while the palette stays open', async () => {
  const client = createQueryClient();
  let engine = runtime('pi');
  serve((_, path) => path === '/character/runtime' ? { status: 200, body: engine } : null);
  render(<QueryClientProvider client={client}><Palette onClose={() => {}} /></QueryClientProvider>);
  const input = screen.getByRole('combobox');
  fireEvent.change(input, { target: { value: '模型提供方' } });
  expect(await screen.findByRole('option', { name: /^模型提供方/ })).toBeTruthy();
  engine = runtime(null);
  act(() => void client.setQueryData(RUNTIME_QUERY.queryKey, engine));
  await waitFor(() => expect(screen.queryByRole('option', { name: /^模型提供方/ })).toBeNull());
  fireEvent.change(input, { target: { value: '对话思考强度' } });
  await choose(/^对话思考强度/);
  expect(window.location.hash).toContain('item=mainEffort');
});

it('lists only permission rows the shell has', async () => {
  vi.spyOn(getBridge().permissions, 'status').mockResolvedValue({ microphone: 'granted' });
  mount('系统权限');
  expect(await screen.findByRole('option', { name: /^麦克风与语音识别/ })).toBeTruthy();
  expect(screen.queryByRole('option', { name: /^屏幕录制/ })).toBeNull();
});

it.each([
  [false, /已关闭/],
  [true, /需重启后台服务/],
])('重新检测 with AI 对话 saved %s and not running says what to do', async (on, words) => {
  await getBridge().settings.save({ 'plugins.light_ai': on });
  serve((_, path) => (path.startsWith('/character/runtime') ? { status: 200, body: { ...runtime(null), ready: false, error: 'plugin_off' } } : null));
  mount('重新检测 AI 引擎');
  await choose(/^重新检测 AI 引擎/);
  await waitFor(() => expect(lastToast()?.[0]).toMatch(words));
  const { action } = lastToast()![1]!;
  expect(action?.label).toBe(on ? undefined : '前往开启');
  if (on) return;
  action!.onClick!();
  expect(window.location.hash).toContain('item=plugins.light_ai');
});

it('search reads no tasks, sessions, conversations or models while their plug-ins are off', async () => {
  const spy = serve();
  setPlugins({ 'plugins.light_ai': false, 'plugins.personal_agent': false, 'plugins.coding_sessions': false });
  mount('模型提供方');
  await waitFor(() => expect(spy.mock.calls.some(([, path]) => path === '/memory')).toBe(true));
  expect(spy.mock.calls.map(([, path]) => path).filter((p) => /^\/(agent|work|sessions|conversations|model|character\/runtime)/.test(p))).toEqual([]);
});

it('Enter on the full name of a plug-in action runs it, though the manual has the same words', async () => {
  const mine = { ...STAGED_PLUGIN, actions: [{ id: 'go', title: '静音', inputs: [] }] };
  const spy = serve((m, path) => (m === 'GET' && path === '/plugins' ? { status: 200, body: pluginsBody({ light_ai: true }, null, false, [mine]) } : m === 'POST' ? { status: 202, body: {} } : null));
  const { input } = mount('静音');
  await waitFor(() => expect(document.querySelector('[data-group="使用手册"]')).toBeTruthy());
  await screen.findByRole('option', { name: /^静音 *礼貌改写/ });
  await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
  expect(posts(spy, `/plugins/${mine.id}/actions/go`)).toHaveLength(1);
});

it('Enter runs the action picked by arrow even after search hits land above it', async () => {
  const { agentd, app } = getBridge();
  const real = agentd.request.bind(agentd);
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  vi.spyOn(agentd, 'request').mockImplementation(async (method, path, body, headers) => {
    const res = await real(method, path, body, headers);
    if (method !== 'GET' || !path.startsWith('/work')) return res;
    await gate;
    const { work } = res.body as { work: Array<{ title: string }> };
    return { ...res, body: { work: work.map((r) => ({ ...r, title: `快速输入 ${r.title}` })), next_cursor: null } };
  });
  const quick = vi.spyOn(app, 'openQuickInput').mockResolvedValue(undefined);
  const { input } = mount('快速输入');
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  fireEvent.keyDown(input, { key: 'ArrowUp' });
  await act(async () => release());
  await screen.findAllByRole('option', { name: /^快速输入 .*任务/ });
  await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
  expect(quick).toHaveBeenCalled();
});

it('Enter that commits an IME candidate runs nothing', async () => {
  const { input, onClose } = mount();
  await act(async () => fireEvent.keyDown(input, { key: 'Enter', isComposing: true }));
  expect(onClose).not.toHaveBeenCalled();
  await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
  expect(onClose).toHaveBeenCalled();
});

const ASK = /^问.+：周报/;
const TASK = /^派一个任务：周报/;
const key = (call: unknown[]) => (call[3] as { 'Idempotency-Key': string })['Idempotency-Key'];

// A dropped connection reads offline even after agentd took the request.
it('asking her again after a lost connection sends the words under the same key, so she answers once', async () => {
  let lost = false;
  const spy = serve((m, p) => (m === 'POST' && p === '/say' && !lost ? ((lost = true), { status: 0, body: null, error: { code: 'offline' } }) : null));
  mount('周报');
  await choose(ASK);
  await waitFor(() => expect(lastToast()?.[1]?.action?.label).toBe('重试'));
  await act(async () => lastToast()![1]!.action!.onClick!());
  await waitFor(() => expect(posts(spy, '/say')).toHaveLength(2));
  const [first, second] = posts(spy, '/say');
  expect(first![2]).toEqual({ text: '周报', answering: '' });
  expect(key(first!)).toBeTruthy();
  expect(key(second!)).toBe(key(first!));
});

it.each([
  ['the service that answered at the first press', { status: 200, body: { answering_id: 'bot a' } }, 'bot a'],
  ['no service when who answered could not be read', { status: 0, body: null, error: { code: 'offline' } }, ''],
])('重试 of a question is for %s', async (_, read, to) => {
  let reads = 0;
  const spy = serve((m, p) => {
    if (p === '/desktop/presence') return reads++ ? { status: 200, body: { answering_id: 'bot b' } } : read;
    return m === 'POST' && p === '/say' ? { status: 409, body: null, error: { code: 'cancelled' } } : null;
  });
  mount('周报');
  await choose(ASK);
  await waitFor(() => expect(lastToast()?.[1]?.action?.label).toBe('重试'));
  await act(async () => lastToast()![1]!.action!.onClick!());
  await waitFor(() => expect(posts(spy, '/say')).toHaveLength(2));
  expect(posts(spy, '/say').map((c) => c[2])).toEqual(Array(2).fill({ text: '周报', answering: to }));
});

it('a follow-up card pressed again after a lost connection keeps its key and says what its button showed', async () => {
  let lost = false;
  const spy = serve((m, p) => (m === 'POST' && p === '/say' && !lost ? ((lost = true), { status: 0, body: null, error: { code: 'offline' } }) : null));
  render(<GuideActions actions={[{ kind: 'ask_followup', label: '再讲讲', prompt: '讲讲怎么删旧分支' }]} />, { wrapper: WithQuery });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /再讲讲/ })));
  await act(async () => lastToast()![1]!.action!.onClick!());
  const [first, second] = posts(spy, '/say');
  expect([first![2], second![2]]).toEqual(Array(2).fill({ text: '讲讲怎么删旧分支', shown: '再讲讲' }));
  expect(key(first!)).toBeTruthy();
  expect(key(second!)).toBe(key(first!));
});

it('a follow-up card whose label is all it says is sent again only to who was answering', async () => {
  let reads = 0;
  const spy = serve((m, p) => {
    if (p === '/desktop/presence') return { status: 200, body: { answering_id: reads++ ? 'bot b' : 'bot a' } };
    return m === 'POST' && p === '/say' ? { status: 0, body: null, error: { code: 'offline' } } : null;
  });
  render(<GuideActions actions={[{ kind: 'ask_followup', label: '查看工资条', prompt: '查看工资条' }]} />, { wrapper: WithQuery });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /查看工资条/ })));
  await act(async () => lastToast()![1]!.action!.onClick!());
  expect(posts(spy, '/say').map((c) => c[2])).toEqual(Array(2).fill({ text: '查看工资条', shown: '查看工资条', answering: 'bot a' }));
});

it('undoing what she changed stays possible when it fails, and is done once', async () => {
  let failing = true;
  const spy = serve((m, p) => (m === 'POST' && p === '/settings/undo' ? (failing ? { status: 409, body: { error: 'setting_not_saved' } } : { status: 204, body: null }) : null));
  render(<GuideActions turnId="line-1" actions={[{ kind: 'undo_settings', label: '撤销', changes: { mute: false } }]} />, { wrapper: WithQuery });
  const press = () => act(async () => fireEvent.click(screen.getByRole('button', { name: /撤销/ })));
  await press();
  expect(lastToast()?.[0]).toContain('没能撤销');
  failing = false;
  await press();
  expect(lastToast()?.[0]).toBe('已撤销');
  await press();
  expect(posts(spy, '/settings/undo').map((c) => c[2])).toEqual([{ turn_id: 'line-1' }, { turn_id: 'line-1' }]);
});

it('a task sent again after a lost connection keeps its key, and takes a new one once agentd has it', async () => {
  let lost = false;
  const spy = serve((m, p) => (m === 'POST' && p === '/work' && !lost ? ((lost = true), { status: 0, body: null, error: { code: 'offline' } }) : null));
  mount('周报');
  for (let sent = 1; sent <= 3; sent++) {
    await choose(TASK);
    await waitFor(() => expect(posts(spy, '/work')).toHaveLength(sent));
  }
  const [a, b, c] = posts(spy, '/work').map(key);
  expect(a).toBeTruthy();
  expect(b).toBe(a);
  expect(c).not.toBe(a);
});

it.each([
  [ASK, '/say', /^你说的「周报」可能已经发出/, '去对话页查看'],
  [TASK, '/work', /^任务「周报」可能已经发出/, '去任务页查看'],
])('%s that agentd did not answer in time offers a look at the page instead of 重试', async (name, path, text, look) => {
  const spy = serve((m, p) => (m === 'POST' && p === path ? { status: 0, body: null, error: { code: 'timeout' } } : null));
  mount('周报');
  await choose(name);
  await waitFor(() => expect(lastToast()?.[0]).toMatch(text));
  expect(lastToast()![1]!.action!.label).toBe(look);
  expect(posts(spy, path)).toHaveLength(1);
});

it('reads private text only when searching and drops the old topics at a desktop switch', async () => {
  const client = createQueryClient();
  const snap = await getBridge().app.runtime();
  let push!: (s: typeof snap) => void;
  rereadOnCharacterSwitch(client, (cb) => ((push = cb), () => {}));
  let title = '';
  const change = (id: string) => {
    title = '搜索话题' + id;
    push({ ...snap, character: { ...snap.character, current: id, switching: false } });
  };
  change('a');
  const spy = serve((_, p) => p === '/conversations' ? { status: 200, body: { conversations: [{ id: title, title, turn_count: 1 }] } } : null);
  render(<QueryClientProvider client={client}><Palette onClose={() => {}} /></QueryClientProvider>);
  await screen.findByRole('option', { name: /^停止/ });
  expect(spy.mock.calls.some(([, path]) => /^\/(memory|conversations)/.test(path))).toBe(false);
  fireEvent.change(screen.getByRole('combobox'), { target: { value: '搜索话题' } });
  await screen.findByRole('option', { name: /搜索话题a/ });
  act(() => change('b'));
  await screen.findByRole('option', { name: /搜索话题b/ });
  expect(screen.queryByRole('option', { name: /搜索话题a/ })).toBeNull();
});

it('a memory deleted on the memory page is gone from search at once', async () => {
  const client = createQueryClient();
  const text = WIRE_FACTS[0]!.text;
  render(<QueryClientProvider client={client}><Palette onClose={() => {}} /></QueryClientProvider>);
  fireEvent.change(screen.getByRole('combobox', { name: '命令' }), { target: { value: text } });
  const rows = () => screen.queryAllByRole('option').filter((o) => o.textContent!.startsWith(text));
  await waitFor(() => expect(rows()).toHaveLength(1));
  act(() => void client.setQueryData<MemoryView>(FACTS_KEY, (v) => v && { ...v, facts: v.facts.filter((f) => f.text !== text) }));
  await waitFor(() => expect(rows()).toHaveLength(0));
});

it('舞蹈 lists the place she dances once, beside its switch, and a feature\'s name finds its place', async () => {
  mount('舞蹈');
  await screen.findByRole('option', { name: /^(开启|关闭) 舞蹈/ });
  const labels = () => screen.getAllByRole('option').map((o) => o.textContent!);
  expect(labels().filter((l) => /^(打开 舞蹈|舞蹈角色(↩|$))/.test(l))).toHaveLength(1);
  cleanup();
  mount('智能体会话');
  expect(labels()).toContain('智能体会话任务');
});

it('while 免打扰 is on, its row ends it', async () => {
  vi.spyOn(getBridge().desktop, 'onState').mockImplementation((cb) => (cb(state({ quiet: true })), () => {}));
  const spy = serve();
  mount('免打扰');
  await choose(/^结束免打扰/);
  await waitFor(() => expect(lastToast()?.[0]).toBe('免打扰已结束'));
  expect(spy.mock.calls.flatMap(([, p, body]) => (p.startsWith('/observation/') ? [[p, body]] : []))).toEqual([['/observation/quiet', { on: false }]]);
});

it('打牌 opens the table while the game is on; its switch comes first only when the words ask to turn it off', async () => {
  await getBridge().settings.save({ 'plugins.card_game': true });
  const spy = serve((m, p) => (p === '/play/blackjack' ? { status: 200, body: { game: null } } : p === '/play/table' && m === 'POST' ? { status: 200, body: { game: null } } : null));
  const { input } = mount('打牌');
  await screen.findByRole('option', { name: /^关闭 和角色打牌/ });
  const labels = () => screen.getAllByRole('option').map((o) => o.textContent!);
  expect(labels()[0]).toMatch(/^打牌/);
  expect(labels().at(-1)).toMatch(/^关闭 和角色打牌/);
  for (const value of ['关闭 打牌', '关闭打牌']) {
    fireEvent.change(input, { target: { value } });
    expect(labels()[0]).toMatch(/^关闭 和角色打牌/);
  }
  fireEvent.change(input, { target: { value: '打牌' } });
  await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
  await waitFor(() => expect(posts(spy, '/play/table')).toHaveLength(1));
});

it('keeps the row that is picked in view when rows that load later push it down', async () => {
  let answer!: () => void;
  const real = getBridge().agentd.request.bind(getBridge().agentd);
  const loaded = new Promise<void>((resolve) => (answer = resolve));
  vi.spyOn(getBridge().agentd, 'request').mockImplementation(async (method, path, body, headers) => {
    if (path.startsWith('/work?')) {
      await loaded;
      return { status: 200, body: { work: [pick(WIRE_WORK, T3)], next_cursor: null } } as never;
    }
    return real(method, path, body, headers);
  });
  const { input } = mount(pick(WIRE_WORK, T3).title.slice(0, 2));
  await screen.findAllByRole('option');
  for (let i = 0; i < 30; i++) fireEvent.keyDown(input, { key: 'ArrowDown' });
  const picked = screen.getByRole('option', { selected: true });
  const into = vi.spyOn(Element.prototype, 'scrollIntoView');
  await act(async () => answer());
  await screen.findAllByRole('option', { name: new RegExp(pick(WIRE_WORK, T3).title) });
  expect(into.mock.contexts.map((el) => (el as Element).textContent)).toContain(picked.textContent);
});
