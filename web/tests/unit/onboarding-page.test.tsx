import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { AgenticComplexBridge, HttpMethod } from '../../src/bridge/protocol';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { CHATGPT, MODELS } from '../../src/mock/fixtures/modelSettings';
import type { WireDiagState } from '../../src/domain';
import { runtime } from '../../src/mock/runtime';
import { OnboardingPage } from '../../src/pages/onboarding/Page';
import { ToastHost } from '../../src/shell/toast';
import { isDisabled } from './dom';
import { pluginsReset } from './plugins';

/** The app starts on Pi. */
const PI = { backend: 'pi', auth_source: 'existing_login' };

type Fake = AgenticComplexBridge;
type Reply = { status: number; body: unknown; error?: { code: string } };
type Answer = (body: unknown) => Reply | Promise<Reply> | undefined;

let shell: Fake;
/** Every request to agentd, `METHOD /path` with its body. */
let sent: Array<[string, unknown]>;
const bodies = (route: string) => sent.filter(([r]) => r === route).map(([, body]) => body);

/** Opens the guide; agentd's `METHOD /path` answers from `over`, every other request from the fake bridge. */
function open(over: Record<string, Answer> = {}, patch: (fake: Fake) => Partial<Fake> = () => ({})) {
  const fake = createFakeBridge({ surface: 'onboarding', still: true });
  sent = [];
  void fake.agentd.request('PUT', '/character/runtime', PI);
  const request = ((method: HttpMethod, path: string, body?: unknown) => {
    sent.push([`${method} ${path}`, body]);
    const r = over[`${method} ${path}`]?.(body);
    return r ? Promise.resolve(r) : fake.agentd.request(method, path, body);
  }) as Fake['agentd']['request'];
  shell = window.agenticComplex = { ...fake, agentd: { ...fake.agentd, request }, ...patch(fake) };
  const router = createRouter({ routeTree: createRootRoute({ component: OnboardingPage }), history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(<QueryClientProvider client={createQueryClient()}><RouterProvider router={router} /><ToastHost /></QueryClientProvider>);
}

const guide = () => document.querySelector('[data-page="onboarding"]') as HTMLElement;
const step = () => guide().getAttribute('data-step');
const row = (id: string) => within(document.querySelector(`[data-row="${id}"]`) as HTMLElement);
const press = (name: string) => fireEvent.click(within(screen.getByRole('group', { name: '首次设置操作' })).getByRole('button', { name }));

async function toStep(n: number) {
  for (let i = 1; i < n; i += 1) {
    await waitFor(() => expect(step()).toBe(String(i)));
    press('下一步');
  }
  await waitFor(() => expect(step()).toBe(String(n)));
}

/** Picks a kernel once its cell can be pressed. */
async function choose(name: RegExp) {
  const cell = await screen.findByRole('radio', { name });
  await waitFor(() => expect(isDisabled(cell)).toBe(false));
  fireEvent.click(cell);
}

const KERNELS = [
  { backend: 'claude', acp_agent: null, name: 'Claude Code', version: null, state: 'signed_out' },
  { backend: 'acp', acp_agent: 'deepseek-harness', name: 'DeepSeek Harness', version: null, state: 'ready' },
];
const localKernels = { 'GET /character/local-kernels': () => ({ status: 200, body: { kernels: KERNELS } }) };

async function pick(select: string, option: string) {
  fireEvent.click(await screen.findByRole('button', { name: select }));
  fireEvent.click(within(await screen.findByRole('listbox', { name: select })).getByRole('option', { name: option }));
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete window.agenticComplex;
  window.location.hash = '';
  sessionStorage.clear();
  pluginsReset();
});

describe('首次设置', () => {
  it('walks to 完成 without testing a model nobody changed, and completes', async () => {
    const finish = vi.fn(async () => null);
    open({}, () => ({ onboarding: { finish } }));
    await screen.findByRole('radiogroup', { name: '角色名册' });
    await toStep(4);
    await screen.findByText('快捷轮盘');
    press('完成');
    await waitFor(() => expect(finish).toHaveBeenCalledWith(true));
    expect(bodies('POST /model/test')).toEqual([]);
  });

  it('keeps quick input but omits the mouse instructions and quality control without a desktop model', async () => {
    open({}, (fake) => ({ character: { ...fake.character, list: async () => (await fake.character.list()).map((c) => ({ ...c, renderEnabled: false })) } }));
    await screen.findByRole('radiogroup', { name: '角色名册' });
    expect(screen.queryByText('画质')).toBeNull();
    await toStep(4);
    await screen.findByText(/无桌面形象/);
    expect(screen.queryByText(/已在桌面运行|快捷轮盘|右键点击|左键点击|悬停/)).toBeNull();
    expect(screen.getByText(/快速输入/)).toBeTruthy();
  });

  it('goes on without a character when the library is empty', async () => {
    open({}, (fake) => ({ character: { ...fake.character, list: async () => [] } }));
    await screen.findByText(/^尚未导入角色/);
    await toStep(2);
  });

  it('stays on its step over a reload of the window', async () => {
    open();
    await toStep(3);
    cleanup();
    open();
    await screen.findByRole('tab', { name: '03 声音' });
    expect(step()).toBe('3');
  });

  it('stays open and says why when its end cannot be saved', async () => {
    open({}, () => ({ onboarding: { finish: async () => Promise.reject({ code: 'failed', detail: '配置未能保存' }) } }));
    await toStep(4);
    press('完成');
    expect((await screen.findByRole('alert')).textContent).toContain('配置未能保存');
    expect(step()).toBe('4');
  });

  it('says that a command of this computer runs the model service, and why its new address was refused', async () => {
    open({ 'GET /model/settings': () => ({ status: 200, body: { ...MODELS, provider: 'compatible' } }) }, (fake) => ({
      services: { ...fake.services, read: async () => ({ ...(await fake.services.read()), llm: { mode: 'local', url: 'http://127.0.0.1:11434/v1', command: ['ollama'], cwd: '' } }),
        save: async () => Promise.reject({ code: 'failed', detail: '磁盘只读' }) },
    }));
    await toStep(2);
    await screen.findByText(/^现在由本机命令启动/);
    fireEvent.change(row('svc_llm').getByRole('textbox'), { target: { value: 'http://192.168.1.20:11434/v1' } });
    fireEvent.click(row('svc_llm').getByRole('button', { name: '保存' }));
    await screen.findByText(/磁盘只读/);
  });

  it('reads the account by itself once the background service is up', async () => {
    let up = false;
    const down = () => (up ? undefined : { status: 0, body: null, error: { code: 'offline' } });
    open({ 'GET /diag/state': down, 'GET /model/settings': down });
    await toStep(2);
    expect(screen.queryByRole('button', { name: '测试' })).toBeNull();
    up = true;
    await waitFor(() => expect(isDisabled(screen.getByRole('button', { name: '测试' }))).toBe(false));
  });

  it('says that a refused account read leaves the rows read-only, and reads it again on 重新连接', async () => {
    let refused = true;
    open({ 'GET /model/settings': () => (refused ? { status: 500, body: { error: 'internal_error' } } : undefined) });
    await toStep(2);
    await screen.findByText(/^未能读取账号配置，/);
    expect(screen.queryByRole('button', { name: '测试' })).toBeNull();
    refused = false;
    fireEvent.click(screen.getByRole('button', { name: '重新连接' }));
    await waitFor(() => expect(isDisabled(screen.getByRole('button', { name: '测试' }))).toBe(false));
  });

  it('takes a ChatGPT sign-in that ends in the browser while this window is covered, and tests it once', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    let chatgpt: typeof CHATGPT = { active: null, pending: true, error: null, profiles: [] };
    open({ 'GET /model/settings': () => ({ status: 200, body: { ...MODELS, provider: 'chatgpt', chatgpt, backends: { ...MODELS.backends, chatgpt: { ...MODELS.backends.chatgpt, model: 'gpt-6' } } } }) });
    await toStep(2);
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(bodies('POST /model/test')).toEqual([]);
    chatgpt = CHATGPT;
    await act(() => vi.advanceTimersByTimeAsync(5000));
    await act(() => vi.advanceTimersByTimeAsync(800));
    expect(bodies('POST /model/test')).toHaveLength(1);
  });

  it('shows the account of the background service that a saved switch restarted', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { agentd } = createFakeBridge({ surface: 'onboarding', still: true });
    let started = '2026-12-01T08:00:00+08:00';
    let has_key = true;
    open({
      'GET /diag/state': async () => {
        const { body } = await agentd.request<WireDiagState>('GET', '/diag/state');
        return { status: 200, body: { ...body!, connections: { ...body!.connections, agentd: { ...body!.connections.agentd, started_at: started } } } };
      },
      'GET /model/settings': () => ({ status: 200, body: { ...MODELS, backends: { ...MODELS.backends, anthropic: { ...MODELS.backends.anthropic, has_key } } } }),
    }, (fake) => ({ settings: { ...fake.settings, save: async (c) => ({ ...(await fake.settings.save(c)), restart: 'backend' }) } }));
    await toStep(2);
    await waitFor(() => expect(isDisabled(screen.getByRole('button', { name: '测试' }))).toBe(false));
    fireEvent.click(screen.getByRole('switch', { name: 'AI 对话' }));
    await screen.findByText('正在重启后台服务');
    fireEvent.click(screen.getByRole('switch', { name: 'AI 对话' }));
    started = '2026-12-01T09:00:00+08:00';
    has_key = false;
    await act(() => vi.advanceTimersByTimeAsync(2000));
    await waitFor(() => expect(isDisabled(screen.getByRole('button', { name: '测试' }))).toBe(true));
  });

  it('installs nothing until the import window is confirmed', async () => {
    let run!: ReturnType<typeof vi.spyOn>;
    open({}, (fake) => ((run = vi.spyOn(fake.character, 'import')), {}));
    fireEvent.click(await screen.findByRole('button', { name: /导入/ }));
    const dialog = await screen.findByRole('dialog', { name: /^导入 \d+ 个文件$/ });
    const steps = () => run.mock.calls.map((c: unknown[]) => (c[0] as { step: string }).step);
    expect(steps()).toEqual(['inspect', 'inspect']);
    fireEvent.click(within(dialog).getByRole('button', { name: /^导入 \d+ 个$/ }));
    await waitFor(() => expect(steps()).toEqual(['inspect', 'inspect', 'start']));
  });

  it('asks the system for a permission only when its 请求授权 is pressed, then opens the drag card when that did not grant it', async () => {
    const request = vi.fn();
    const guide = vi.fn(async () => 'granted' as const);
    open({}, (fake) => ({
      settings: { ...fake.settings, read: async () => {
        const s = await fake.settings.read();
        return { ...s, saved: { ...s.saved, hk_ptt: '' }, statusActions: { hk_ptt: ['open_permissions'] } };
      } },
      permissions: { ...fake.permissions, request: (kind) => (request(kind), fake.permissions.request(kind)), guide },
    }));
    await toStep(3);
    const key = within(await screen.findByRole('group', { name: '输入监控' })).getByRole('button', { name: '请求授权' });
    expect(request).not.toHaveBeenCalled();
    fireEvent.click(key);
    await waitFor(() => expect(guide).toHaveBeenCalledWith('inputMonitoring', expect.anything()));
    expect(request.mock.calls).toEqual([['inputMonitoring']]);
  });

  it('stops asking for Input Monitoring when a shortcut replaces Right Option', async () => {
    open({}, (fake) => ({ settings: { ...fake.settings, recordHotkey: async () => 'control+option+v' } }));
    await toStep(3);
    await screen.findByRole('group', { name: '输入监控' });
    fireEvent.click(row('hk_ptt').getByRole('button', { name: '更改' }));
    await row('hk_ptt').findByText('V');
    expect(screen.queryByRole('group', { name: '输入监控' })).toBeNull();
    expect(row('microphone').getByText('已允许')).toBeTruthy();
    press('下一步');
    await screen.findByText('已就绪');
    expect(screen.queryByRole('button', { name: '前往授权' })).toBeNull();
  });

  it('offers to set a cleared Hold to Talk shortcut instead of requesting access or reporting it ready', async () => {
    open({}, (fake) => {
      void fake.settings.save({ hk_ptt: '' });
      return {};
    });
    await toStep(4);
    const status = within(screen.getByText('按住说话').parentElement!);
    await status.findByText('未配置');
    fireEvent.click(status.getByRole('button', { name: '前往配置' }));
    await screen.findByRole('group', { name: '按住说话' });
    expect(screen.queryByRole('group', { name: '输入监控' })).toBeNull();
  });

  it('reports a new microphone grant on return, even if an older check finishes last', async () => {
    const status = vi.fn<Fake['permissions']['status']>().mockResolvedValue({ microphone: 'denied' });
    const focus = () => act(async () => void window.dispatchEvent(new Event('focus')));
    const notices = () => screen.queryAllByText(/^麦克风与语音识别：.*已允许/);
    open({}, (fake) => ({ permissions: { ...fake.permissions, status } }));
    await toStep(3);
    await screen.findByText('未允许');
    let finish!: () => void;
    status.mockReturnValueOnce(new Promise((r) => { finish = () => r({ microphone: 'denied' }); }));
    await focus();
    status.mockResolvedValue({ microphone: 'granted' });
    await focus();
    expect(notices()).toHaveLength(1);
    await act(async () => finish());
    expect(row('microphone').getByText('已允许')).toBeTruthy();
    await focus();
    status.mockRejectedValueOnce(new Error('offline'));
    await focus();
    await focus();
    expect(notices()).toHaveLength(1);
  });

  it('drops the missing microphone warning once reconnected, despite a late device list', async () => {
    const enumerateDevices = vi.fn(async (): Promise<{ kind: string }[]> => []);
    const media = Object.assign(new EventTarget(), { enumerateDevices });
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { mediaDevices: media }));
    const change = () => act(async () => void media.dispatchEvent(new Event('devicechange')));
    open({}, (fake) => {
      void fake.settings.save({ hk_ptt: 'control+option+v' });
      return {};
    });
    await toStep(3);
    await screen.findByText(/^没有找到麦克风/);
    press('下一步');
    await screen.findByText('连接麦克风后才能按住说话');
    let finish!: () => void;
    enumerateDevices.mockReturnValueOnce(new Promise((r) => { finish = () => r([]); }));
    await change();
    enumerateDevices.mockResolvedValue([{ kind: 'audioinput' }]);
    await change();
    await act(async () => finish());
    expect(screen.queryByText('连接麦克风后才能按住说话')).toBeNull();
    expect(within(screen.getByText('按住说话').parentElement!).getByText('已就绪')).toBeTruthy();
  });

  it('starts the voice model’s download only on 下载, and 取消 stops it', async () => {
    const absent = { state: 'absent', fraction: null, bytes_done: null, bytes_total: 2_636_117_526, reason: null, in_use: true, old: [] };
    let base: Record<string, unknown> = absent;
    const answer = () => ({ status: 200, body: base });
    open({
      'GET /voice/base': answer,
      'POST /voice/base/retry': () => ((base = { ...absent, state: 'downloading', fraction: 0.25, bytes_done: 659_029_381 }), answer()),
      'POST /voice/base/cancel': () => ((base = absent), answer()),
    });
    void shell.settings.save({ voiceProvider: 'gsv_cpp' });
    await toStep(3);
    const model = within(await screen.findByRole('group', { name: '语音底模' }));
    const download = model.getByRole('button', { name: '下载' });
    expect(bodies('POST /voice/base/retry')).toHaveLength(0);
    fireEvent.click(download);
    fireEvent.click(await model.findByRole('button', { name: '取消' }));
    await model.findByRole('button', { name: '下载' });
    expect(bodies('POST /voice/base/retry')).toHaveLength(1);
  });

  it('tests a picked model once, whether 测试 is pressed first or not', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const unknown = { context_window: null, max_tokens: null, input: null, reasoning: null, thinking_levels: null, priced: null };
    let model = '';
    const settings = () => ({ status: 200, body: { ...MODELS, provider: 'chatgpt', chatgpt: CHATGPT, backends: { ...MODELS.backends, chatgpt: { ...MODELS.backends.chatgpt, model } } } });
    open({
      'GET /model/settings': settings,
      'POST /model/settings': (body) => ((model = (body as { model?: string }).model ?? model), settings()),
      'POST /model/catalog': () => ({ status: 200, body: { providers: [], models: ['A', 'B'].map((id) => ({ id, name: id, ...unknown })) } }),
    });
    await toStep(2);
    const pass = () => act(() => vi.advanceTimersByTimeAsync(800));
    const tests = () => bodies('POST /model/test').length;
    await pick('模型', 'A');
    await waitFor(() => expect(model).toBe('A'));
    await pass();
    await waitFor(() => expect(tests()).toBe(1));
    await pick('模型', 'B');
    await waitFor(() => expect(model).toBe('B'));
    fireEvent.click(await screen.findByRole('button', { name: '测试' }));
    await pass();
    await pass();
    expect(tests()).toBe(2);
  });

  it('gives 对话 to the picked kernel of this machine without the last one’s model, and back to Pi', async () => {
    open(localKernels);
    await toStep(2);
    await choose(/^DeepSeek Harness/);
    await waitFor(() => expect(bodies('PUT /character/runtime')).toHaveLength(1));
    await choose(/^Pi/);
    await waitFor(() => expect(bodies('PUT /character/runtime')).toHaveLength(2));
    expect(bodies('PUT /character/runtime')).toEqual([
      { ...PI, backend: 'acp', acp_agent: 'deepseek-harness' },
      PI,
    ]);
  });

  it('shows the Codex that agentd picked by itself once it has, uses it for nothing before it is picked here, and saves that pick', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let found = false;
    const auto = () => ({ status: 200, body: { ...runtime('pi'), provider: '', auth_source: 'existing_login', auto_selected: true, ...(found ? { backend: 'codex', ready: true, error: null } : { ready: false, error: 'pi_connection_missing', installed_runtimes_pending: true }) } });
    open({
      'GET /character/runtime': auto,
      'GET /character/local-kernels': () => ({ status: 200, body: { kernels: [{ backend: 'codex', acp_agent: null, name: 'Codex', version: null, state: 'ready' }] } }),
      'GET /model/settings': () => ({ status: 200, body: { ...MODELS, provider: 'chatgpt', chatgpt: { active: null, pending: false, error: null, profiles: [] } } }),
    });
    await toStep(2);
    expect((await screen.findByRole('radio', { name: /^Pi/ })).getAttribute('aria-checked')).toBe('true');
    await pick('模型提供方', '兼容 API');
    await waitFor(() => expect(bodies('POST /model/settings')).toHaveLength(1));
    found = true;
    await act(() => vi.advanceTimersByTimeAsync(2000));
    await waitFor(() => expect(screen.getByRole('radio', { name: /^Codex/ }).getAttribute('aria-checked')).toBe('true'));
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(bodies('POST /model/test')).toEqual([]);
    fireEvent.click(screen.getByRole('tab', { name: /^04/ }));
    await waitFor(() => expect(guide().textContent).toContain('已配置 │ Codex'));
    fireEvent.click(screen.getByRole('tab', { name: /^02/ }));
    await choose(/^Codex/);
    await waitFor(() => expect(bodies('PUT /character/runtime')).toEqual([{ backend: 'codex', auth_source: 'existing_login' }]));
  });

  it('offers no undo to an engine the user did not pick', async () => {
    let saved: Record<string, unknown> | null = null;
    const codex = { ...runtime('pi'), provider: '', auth_source: 'existing_login', backend: 'codex', ready: true, error: null };
    open({
      'GET /character/runtime': () => ({ status: 200, body: { ...codex, auto_selected: saved === null, ...saved } }),
      'PUT /character/runtime': (body: unknown) => {
        saved = body as Record<string, unknown>;
        return { status: 200, body: { ...codex, auto_selected: false, ...saved } };
      },
      'GET /character/local-kernels': () => ({ status: 200, body: { kernels: [{ backend: 'codex', acp_agent: null, name: 'Codex', version: null, state: 'ready' }] } }),
    });
    await toStep(2);
    await screen.findByRole('radio', { name: /^Codex/ });
    await choose(/^Pi/);
    await waitFor(() => expect(bodies('PUT /character/runtime')).toHaveLength(1));
    await screen.findAllByText(/^已将 AI 引擎切换为/);
    expect(screen.queryByRole('button', { name: '撤销' })).toBeNull();
  });

  it('says which engine answers while the one just picked is signed out', async () => {
    const pi = runtime('pi');
    open({
      ...localKernels,
      'GET /character/runtime': () => ({ status: 200, body: { ...pi, backend: 'codex', auto_selected: true } }),
      'PUT /character/runtime': () => ({ status: 200, body: { ...pi, routes: { ...pi.routes, chat: { ...pi.routes.chat, using: { backend: 'codex', auth_source: 'existing_login' } } } } }),
    });
    await toStep(2);
    await choose(/^Pi/);
    await screen.findAllByText(/没有登录，现在自动改用/);
  });

  it('saves a click on the Pi that is on screen while agentd has only picked it by itself', async () => {
    open({ 'GET /character/runtime': () => ({ status: 200, body: { ...runtime('pi'), auth_source: 'existing_login', auto_selected: true } }) });
    await toStep(2);
    await choose(/^Pi/);
    await waitFor(() => expect(bodies('PUT /character/runtime')).toEqual([PI]));
  });

  it('takes a sign-in made in a terminal once the window gets the focus again', async () => {
    const answer = (demo: string | null) => () => ({ status: 200, body: runtime(demo) });
    open({ 'GET /character/runtime': answer('kernel'), 'GET /character/runtime?refresh=1': answer(null), 'GET /character/local-kernels': () => ({ status: 200, body: { kernels: [{ ...KERNELS[0], backend: 'codex', name: 'Codex' }] } }) });
    await toStep(2);
    await screen.findByRole('radio', { name: /^Codex.*未登录/ });
    await act(async () => void window.dispatchEvent(new Event('focus')));
    await screen.findByRole('radio', { name: /^Codex.*可用/ });
  });

  it('names a saved ACP agent the guide does not offer, never by its id', async () => {
    open({ ...localKernels, 'GET /character/runtime': () => ({ status: 200, body: { ...runtime('pi'), backend: 'acp', acp_agent: 'kimi' } }) });
    await toStep(2);
    expect((await screen.findByRole('radio', { name: /^Kimi Code/ })).getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByRole('radio', { name: /^(acp:)?kimi/ })).toBeNull();
  });

  it('never saves an API key typed for one service for another', async () => {
    open();
    await toStep(2);
    await waitFor(() => expect(row('apikey').getByRole('button', { name: '更换' })).toBeTruthy());
    fireEvent.click(row('apikey').getByRole('button', { name: '更换' }));
    const field = () => row('apikey').getByLabelText('API Key', { selector: 'input' }) as HTMLInputElement;
    fireEvent.change(field(), { target: { value: 'sk-ant-0123456789' } });
    await pick('模型提供方', 'OpenAI API');
    await waitFor(() => expect(field().value).toBe(''));
    fireEvent.click(row('apikey').getByRole('button', { name: '保存' }));
    await act(async () => {});
    expect(bodies('POST /model/settings')).toEqual([{ provider: 'openai' }]);
    fireEvent.change(field(), { target: { value: 'x' } });
    fireEvent.click(row('apikey').getByRole('button', { name: '保存' }));
    await waitFor(() => expect(bodies('POST /model/settings').at(-1)).toEqual({ provider: 'openai', api_key: 'x' }));
  });

  it('keeps drafts and late saves separate across providers in Pi’s catalog', async () => {
    let saved!: () => void;
    open({ 'POST /model/settings': (body) => {
      if ((body as { api_key?: string }).api_key === 'first-draft') return new Promise((resolve) => {
        saved = () => resolve({ status: 200, body: MODELS });
      });
    } });
    await toStep(2);
    await screen.findByText('Anthropic API');
    const field = () => row('apikey').getByLabelText('API Key', { selector: 'input' }) as HTMLInputElement;
    const change = async (name: string) => {
      await pick('模型提供方', name);
      await waitFor(() => expect(row('svc').getByText(name)).toBeTruthy());
      expect(field().value).toBe('');
    };
    await change('Groq');
    fireEvent.change(field(), { target: { value: 'unsaved-draft' } });
    await change('OpenRouter');
    await change('Groq');
    fireEvent.change(field(), { target: { value: 'first-draft' } });
    fireEvent.click(row('apikey').getByRole('button', { name: '保存' }));
    await change('OpenRouter');
    fireEvent.change(field(), { target: { value: 'second-draft' } });
    await act(async () => saved());
    await screen.findByText('API Key 已保存');
    expect(field().value).toBe('second-draft');
    fireEvent.click(row('apikey').getByRole('button', { name: '保存' }));
    await waitFor(() => expect(bodies('POST /model/settings').filter((b) => 'api_key' in (b as object))).toEqual([
      { provider: 'pi_catalog', pi_provider: 'groq', api_key: 'first-draft' },
      { provider: 'pi_catalog', pi_provider: 'openrouter', api_key: 'second-draft' },
    ]));
  });

  it('leaves 无需密钥 behind when another service than the compatible API is picked', async () => {
    open({
      'GET /model/settings': () => ({ status: 200, body: { ...MODELS, provider: 'compatible' } }),
      'GET /character/runtime': () => ({ status: 200, body: { ...runtime('pi'), auth_source: 'local_no_auth' } }),
    });
    await toStep(2);
    await waitFor(() => expect(row('apikey').queryByLabelText('API Key', { selector: 'input' })).toBeNull());
    await pick('模型提供方', 'DeepSeek');
    await waitFor(() => expect(bodies('POST /model/settings')).toEqual([{ provider: 'deepseek' }]));
    expect(bodies('PUT /character/runtime')).toEqual([{ auth_source: 'api_key' }]);
  });

  it('takes the next kernel only once the first is saved, so the later pick is the one that runs', async () => {
    let first: (() => void) | undefined;
    const sentKernels = () => bodies('PUT /character/runtime').map((b) => (b as { backend: string }).backend);
    open({
      ...localKernels,
      'PUT /character/runtime': (body) => {
        const saved = { status: 200, body: { ...runtime('pi'), error: null, ...(body as object) } };
        return first ? saved : new Promise((r) => (first = () => r(saved)));
      },
    });
    await toStep(2);
    await choose(/^DeepSeek Harness/);
    fireEvent.click(screen.getByRole('radio', { name: /^Claude Code/ }));
    expect(sentKernels()).toEqual(['acp']);
    await act(async () => first!());
    await choose(/^Claude Code/);
    await waitFor(() => expect(screen.getByRole('radio', { name: /^Claude Code/ }).getAttribute('aria-checked')).toBe('true'));
    expect(sentKernels()).toEqual(['acp', 'claude']);
  });

  it('leaves a kernel that is signed out on this machine on its own sign-in until the one in the app came through', async () => {
    open(localKernels);
    await toStep(2);
    await choose(/^Claude Code/);
    await waitFor(() => expect(bodies('PUT /character/runtime')).toEqual([expect.objectContaining({ backend: 'claude', auth_source: 'existing_login' })]));
  });

  it('tests no model before a change, nor once AI 对话 is turned off after one', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    open();
    await toStep(2);
    const settled = () => act(() => vi.advanceTimersByTimeAsync(2000));
    await screen.findByText('尚未测试');
    await pick('模型提供方', 'Anthropic API');
    await pick('模型', 'Claude Haiku 5.5');
    await settled();
    expect(bodies('POST /model/test')).toEqual([]);
    await pick('模型', 'Claude Sonnet 5');
    await waitFor(() => expect(bodies('POST /model/settings')).toHaveLength(1));
    fireEvent.click(screen.getByRole('switch', { name: 'AI 对话' }));
    await waitFor(async () => expect((await shell.settings.read()).saved['plugins.light_ai']).toBe(false));
    await settled();
    expect(bodies('POST /model/test')).toEqual([]);
  });

  it.each([true, false])('下载 of the Breeze model asks once and does not download an installed one (installed: %s)', async (installed) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const model = { id: 'q8_0', name: 'Q8_0', precision: 'q8_0', bytes: 3_568_844_480, estimate_gib: 4.7, default: true, installed, current: false, source: null };
    // A guide that asks again and again is left waiting, so this test ends.
    const answer = () => (sent.filter(([r]) => r.startsWith('POST /voice/models')).length > 2 ? new Promise<Reply>(() => {}) : { status: 200, body: { models: [model], job: null, current: null } });
    open({ 'GET /voice/models': answer, 'POST /voice/models/download': answer, 'POST /voice/models/activate': answer });
    void shell.settings.save({ voiceProvider: 'breeze_cpp' });
    await toStep(3);
    fireEvent.click(await screen.findByRole('button', { name: '下载' }));
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(bodies('POST /voice/models/download')).toHaveLength(installed ? 0 : 1);
    expect(bodies('POST /voice/models/activate')).toHaveLength(installed ? 1 : 0);
  });

  it('shows a voice test only for the character it ran for', async () => {
    open({}, (fake) => ({ character: { ...fake.character, list: async () => (await fake.character.list()).map((c) => ({ ...c, voice: true })) } }));
    await toStep(3);
    fireEvent.click(await screen.findByRole('button', { name: '测试' }));
    await screen.findByText(/^语音正常/);
    fireEvent.click(screen.getByRole('tab', { name: '01 角色' }));
    fireEvent.click(await screen.findByRole('radio', { name: /^佩丽卡/ }));
    await waitFor(() => expect(screen.getByRole('radio', { name: /^佩丽卡/ }).getAttribute('aria-checked')).toBe('true'));
    fireEvent.click(screen.getByRole('tab', { name: '03 声音' }));
    await screen.findByRole('button', { name: '测试' });
    expect(screen.queryByText(/^语音正常/)).toBeNull();
  });

  it('opened in the main window, runs the setup again only once confirmed', async () => {
    const action = vi.fn(async () => {});
    open({}, (fake) => ({ surface: 'main', app: { ...fake.app, action } }));
    fireEvent.click(await screen.findByRole('button', { name: '重新运行首次设置' }));
    const ask = await screen.findByRole('dialog', { name: '重新运行首次设置？' });
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(within(ask).getByRole('button', { name: '开始' }));
    await waitFor(() => expect(action).toHaveBeenCalledWith('open_onboarding'));
  });

  it('waits for the restarted background service, not the old one still answering, and stops waiting after 90 s', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    open({}, (fake) => ({ settings: { ...fake.settings, save: async (c) => ({ ...(await fake.settings.save(c)), restart: 'backend' }) } }));
    await toStep(2);
    await waitFor(() => expect(isDisabled(screen.getByRole('button', { name: '测试' }))).toBe(false));
    fireEvent.click(screen.getByRole('switch', { name: 'AI 对话' }));
    await screen.findByText('正在重启后台服务');
    await act(() => vi.advanceTimersByTimeAsync(80_000));
    expect(screen.queryAllByText('正在重启后台服务')).not.toEqual([]);
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(screen.queryAllByText('后台服务尚未完成重启')).not.toEqual([]);
  });

  it('says at once that the restarted background service could not start', async () => {
    let push: (state: RuntimeSnapshot['processes']['agentd']['state']) => void = () => {};
    open({}, (fake) => ({
      settings: { ...fake.settings, save: async (c) => ({ ...(await fake.settings.save(c)), restart: 'backend' }) },
      app: { ...fake.app, onRuntime: (cb) => {
        void createFakeBridge({ surface: 'main', still: true }).app.runtime().then((s) => { push = (state) => cb({ ...s, processes: { ...s.processes, agentd: { ...s.processes.agentd, state } } }); push('running'); });
        return () => {};
      } },
    }));
    await toStep(2);
    await waitFor(() => expect(isDisabled(screen.getByRole('button', { name: '测试' }))).toBe(false));
    fireEvent.click(screen.getByRole('switch', { name: 'AI 对话' }));
    await screen.findByText('正在重启后台服务');
    act(() => push('failed'));
    expect((await screen.findAllByText('后台服务尚未完成重启')).length).toBeGreaterThan(0);
  });

  it('shows the local kernel error on 完成 instead of 未配置账号', async () => {
    open({
      'GET /character/runtime': () => ({ status: 200, body: { ...runtime('pi'), backend: 'codex', ready: false, error: 'runtime_discovery_pending' } }),
      'GET /character/local-kernels': () => ({ status: 200, body: { kernels: [{ backend: 'codex', acp_agent: null, name: 'Codex', version: null, state: 'ready' }] } }),
    });
    await toStep(4);
    await screen.findByText('正在检测本地 AI 引擎…');
    expect(screen.queryByText('未配置账号')).toBeNull();
  });
});
