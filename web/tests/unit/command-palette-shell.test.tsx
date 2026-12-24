import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import type { AgentdResponse } from '../../src/bridge/protocol';
import { FACTS_KEY, type MemoryView } from '../../src/data/memory';
import { createQueryClient } from '../../src/data/queryClient';
import type { Task } from '../../src/domain';
import { pick, TASKS } from '../../src/mock/fixtures';
import { T1, T3, T4 } from '../../src/mock/fixtures/ids';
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

it.each<[string, Partial<Task>, string, unknown]>([
  ['a job', { id: T3, job_id: T3.slice(4), status: 'running' }, `/agent/jobs/${T3.slice(4)}/cancel`, {}],
  ['a character task', { id: 'task:character-run-77a2', job_id: null, task_id: 'character-run-77a2', target: 'character' }, '/tasks/character-run-77a2/cancel', {}],
  ['a coding task', { id: 'task:t-c07a', job_id: null, task_id: 't-c07a', target: 'codex', source: 'code', run_id: 'run-5b20', generation: 2 }, '/agent/runs/run-5b20/cancel', { generation: 2 }],
])('stopping %s stops that one and says so', async (_, over, path, body) => {
  const spy = serve();
  await stopTask({ ...t1, ...over });
  expect(posts(spy, path).map((c) => c[2])).toEqual([body]);
  expect(lastToast()?.[0]).toBe(`已停止「${t1.title}」`);
});

it('a stop that did not happen does not read 已停止, and 重试 asks for it again', async () => {
  await stopTask(pick(TASKS, T4));
  expect(lastToast()?.[0]).toBe('该任务已结束，无需停止');
  const spy = serve((m) => (m === 'POST' ? { status: 0, body: null, error: { code: 'offline' } } : null));
  await stopTask({ ...t1, id: T3, job_id: T3.slice(4), status: 'running' });
  expect(lastToast()?.[0]).toBe('停止失败：后台服务未运行');
  await act(async () => lastToast()![1]!.action!.onClick!());
  expect(posts(spy, `/agent/jobs/${T3.slice(4)}/cancel`)).toHaveLength(2);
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

it('search reads no tasks, sessions or conversations while their plug-ins are off', async () => {
  const spy = serve();
  setPlugins({ 'plugins.light_ai': false, 'plugins.personal_agent': false, 'plugins.coding_sessions': false });
  mount('周报');
  await waitFor(() => expect(spy.mock.calls.some(([, path]) => path === '/memory')).toBe(true));
  expect(spy.mock.calls.map(([, path]) => path).filter((p) => /^\/(agent|tasks|sessions|conversations)/.test(p))).toEqual([]);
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
    if (method !== 'GET' || !path.startsWith('/agent/tasks')) return res;
    await gate;
    const tasks = (res.body as { tasks: Array<{ title: string }> }).tasks;
    return { ...res, body: { tasks: tasks.map((r) => ({ ...r, title: `快速输入 ${r.title}` })) } };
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
  expect(first![2]).toEqual({ text: '周报' });
  expect(key(first!)).toBeTruthy();
  expect(key(second!)).toBe(key(first!));
});

it('a follow-up card pressed again after a lost connection keeps its key too', async () => {
  let lost = false;
  const spy = serve((m, p) => (m === 'POST' && p === '/say' && !lost ? ((lost = true), { status: 0, body: null, error: { code: 'offline' } }) : null));
  render(<GuideActions actions={[{ kind: 'ask_followup', label: '再讲讲', prompt: '再讲讲' }]} />, { wrapper: WithQuery });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /再讲讲/ })));
  await act(async () => lastToast()![1]!.action!.onClick!());
  const [first, second] = posts(spy, '/say');
  expect(key(first!)).toBeTruthy();
  expect(key(second!)).toBe(key(first!));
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
  const spy = serve((m, p) => (m === 'POST' && p === '/agent/jobs' && !lost ? ((lost = true), { status: 0, body: null, error: { code: 'offline' } }) : null));
  mount('周报');
  for (let sent = 1; sent <= 3; sent++) {
    await choose(TASK);
    await waitFor(() => expect(posts(spy, '/agent/jobs')).toHaveLength(sent));
  }
  const [a, b, c] = posts(spy, '/agent/jobs').map(key);
  expect(a).toBeTruthy();
  expect(b).toBe(a);
  expect(c).not.toBe(a);
});

it.each([
  [ASK, '/say', /^你说的「周报」可能已经发出/, '去对话页查看'],
  [TASK, '/agent/jobs', /^任务「周报」可能已经发出/, '去任务页查看'],
])('%s that agentd did not answer in time offers a look at the page instead of 重试', async (name, path, text, look) => {
  const spy = serve((m, p) => (m === 'POST' && p === path ? { status: 0, body: null, error: { code: 'timeout' } } : null));
  mount('周报');
  await choose(name);
  await waitFor(() => expect(lastToast()?.[0]).toMatch(text));
  expect(lastToast()![1]!.action!.label).toBe(look);
  expect(posts(spy, path)).toHaveLength(1);
});

it('her memories and topics are read only once a letter is typed', async () => {
  const spy = serve();
  const { input } = mount();
  await screen.findByRole('option', { name: /^停止/ });
  const read = () => spy.mock.calls.map(([, path]) => path).filter((p) => /^\/(memory|conversations)/.test(p));
  expect(read()).toEqual([]);
  fireEvent.change(input, { target: { value: '周' } });
  await waitFor(() => expect(read().sort()).toEqual(['/conversations', '/memory']));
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

it('舞蹈 lists the place she dances once, beside its switch, and a feature\'s name finds its page', async () => {
  mount('舞蹈');
  await screen.findByRole('option', { name: /^(开启|关闭) 舞蹈/ });
  const labels = () => screen.getAllByRole('option').map((o) => o.textContent!);
  expect(labels().filter((l) => /^(打开 舞蹈|舞蹈角色(↩|$))/.test(l))).toHaveLength(1);
  cleanup();
  mount('智能体会话');
  expect(labels().filter((l) => /^任务/.test(l))).toHaveLength(1);
});

it('while 免打扰 is on, its row ends it', async () => {
  vi.spyOn(getBridge().desktop, 'onState').mockImplementation((cb) => (cb(state({ quiet: true })), () => {}));
  const spy = serve();
  mount('免打扰');
  await choose(/^结束免打扰/);
  await waitFor(() => expect(lastToast()?.[0]).toBe('免打扰已结束'));
  expect(spy.mock.calls.flatMap(([, p, body]) => (p.startsWith('/observation/') ? [[p, body]] : []))).toEqual([['/observation/quiet', { on: false }]]);
});
