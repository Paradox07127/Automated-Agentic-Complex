import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import type { AgentdResponse } from '../../src/bridge/protocol';
import { readConversations } from '../../src/data/conversations';
import { fromConversation, type Task } from '../../src/domain';
import i18n from '../../src/i18n';
import { pick, TASKS, WIRE_CONVERSATIONS } from '../../src/mock/fixtures';
import { T1, T3 } from '../../src/mock/fixtures/ids';
import { pluginsBody, STAGED_PLUGIN } from '../../src/mock/plugins';
import { runtime } from '../../src/mock/runtime';
import { CmdPalette, stopTask } from '../../src/shell/CmdPalette';
import { loadPaletteIndex } from '../../src/shell/CmdPalette.data';
import { visibleRoutes } from '../../src/shell/registry';
import { toast as pushToast } from '../../src/shell/toast';
import { state } from './desktopHarness';
import { pluginsOn, pluginsReset, setPlugins } from './plugins';
import { WithQuery } from './withQuery';
// Loaded here, not inside a test: a cold load on a busy machine outlasts the wait of the first test that needs it.
import '../../src/features/codex/data';
import '../../src/locales/en';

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

function mount(query = '') {
  const onClose = vi.fn();
  render(<CmdPalette routes={visibleRoutes(true)} onClose={onClose} />, { wrapper: WithQuery });
  const input = screen.getByRole('combobox', { name: '命令' });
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
  await stopTask(t1);
  expect(lastToast()?.[0]).toBe('当前任务待复核，无法停止');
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

it('开启语音 on a slow machine saves nothing and opens its card, which asks first', async () => {
  serve((_, path) => (path.startsWith('/capabilities') ? { status: 200, body: { voice_slow: true } } : null));
  setPlugins({ 'plugins.voice': false });
  await getBridge().settings.save({ 'plugins.voice': false });
  const save = vi.spyOn(getBridge().settings, 'save');
  mount('语音');
  await choose(/^开启 语音/);
  await waitFor(() => expect(window.location.hash).toMatch(/item=plugins\.voice/));
  expect(save).not.toHaveBeenCalled();
});

it('关闭屏幕感知 saves nothing and opens its card, which asks about the records it made', async () => {
  await getBridge().settings.save({ 'plugins.screen_awareness': true });
  const save = vi.spyOn(getBridge().settings, 'save');
  mount('屏幕感知');
  await choose(/^关闭 屏幕感知/);
  await waitFor(() => expect(window.location.hash).toMatch(/item=plugins\.screen_awareness/));
  expect(save).not.toHaveBeenCalled();
});

it.each([
  [false, /已关闭/],
  [true, /需重启后台服务/],
])('重新检测 with AI 对话 saved %s and not running says what to do', async (on, words) => {
  await getBridge().settings.save({ 'plugins.light_ai': on, 'plugins.harness_bridge': on });
  serve((_, path) => (path.startsWith('/character/runtime') ? { status: 200, body: { ...runtime(null), ready: false, error: 'plugin_off' } } : null));
  mount('重新检测 AI 引擎');
  await choose(/^重新检测 AI 引擎/);
  await waitFor(() => expect(lastToast()?.[0]).toMatch(words));
});

it('search reads no tasks, sessions or conversations while their plug-ins are off', async () => {
  const spy = serve();
  setPlugins({ 'plugins.light_ai': false, 'plugins.harness_bridge': false, 'plugins.personal_agent': false, 'plugins.coding_sessions': false });
  await loadPaletteIndex();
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

it('while quiet time runs, 免打扰 ends it and resumes 观察, as her wheel does', async () => {
  vi.spyOn(getBridge().desktop, 'action').mockRejectedValue({ code: 'not_implemented' });
  vi.spyOn(getBridge().desktop, 'onState').mockImplementation((cb) => (cb(state({ quietUntil: Date.now() + 60_000 })), () => {}));
  const spy = serve();
  mount('免打扰');
  await choose(/^结束免打扰/);
  await waitFor(() => expect(lastToast()?.[0]).toBe('免打扰已结束'));
  expect(spy.mock.calls.flatMap(([, p, body]) => (p.startsWith('/observation/') ? [[p, body]] : []))).toEqual([['/observation/quiet', { until: null }], ['/observation/meeting', { on: false }], ['/observation/paused', { minutes: 0 }]]);
});

it('a topic nobody named has its name in the display language in every list', async () => {
  const row = { ...WIRE_CONVERSATIONS[0]!, title: '新对话' };
  serve((_, path) => (path === '/conversations' ? { status: 200, body: { conversations: [row], busy: false } } : null));
  await i18n.changeLanguage('en');
  try {
    const lists = [(await readConversations()).conversations, (await loadPaletteIndex()).conversations, [fromConversation(row, Date.now())]];
    expect(lists.map((l) => l[0]!.title)).toEqual(['New Topic', 'New Topic', 'New Topic']);
  } finally {
    await i18n.changeLanguage('zh-Hans');
  }
});
