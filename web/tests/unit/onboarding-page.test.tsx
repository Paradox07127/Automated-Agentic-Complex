// First-run guide (pages/onboarding): 角色 → 对话 → 声音 → 完成 over the bridge's onboarding ops, each row saving the settings page's value.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, OnboardingOps, OnboardingState } from '../../src/bridge/protocol';
import { OnboardingPage } from '../../src/pages/onboarding/Page';
import { CHATGPT, MODELS } from '../../src/mock/fixtures/modelSettings';
import type { WireCatalog } from '../../src/pages/settings/wire';
import { createQueryClient } from '../../src/data/queryClient';
import { stateVisual } from '../../src/domain/status';
import { WIRE_TTS } from '../../src/mock/fixtures/wire/system';
import { labelOf } from '../../src/pages/settings/registry';
import { Layout } from '../../src/shell/Layout';
import { ToastHost } from '../../src/shell/toast';
import { stubMatchMedia } from './mediaStub';
import { isDisabled } from './dom';
import { pluginsReset } from './plugins';

const LOCAL_KERNELS = [
  { backend: 'codex', acp_agent: null, name: 'Codex', version: '0.130.0', state: 'ready' },
  { backend: 'claude', acp_agent: null, name: 'Claude Code', version: '3.1.0', state: 'signed_out' },
  { backend: 'acp', acp_agent: 'deepseek-harness', name: 'DeepSeek Harness', version: null, state: 'ready' },
];
/** GET /voice/base of a base model that is not downloaded yet, under the engine that runs from it. */
const ABSENT = { state: 'absent', fraction: null, bytes_done: null, bytes_total: 2_636_117_526, reason: null, version: 'gsv-v5-9bee803', variant: 'v5turbo', in_use: true, old: [] };
const UNKNOWN = { context_window: null, max_tokens: null, input: null, reasoning: null, thinking_levels: null, priced: null };
/** `POST /model/catalog` of a ChatGPT subscription: its own /models, without Pi's capabilities. */
const GPT_CATALOG: WireCatalog = { providers: [], models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', ...UNKNOWN }, { id: 'gpt-6-luna', name: 'GPT-6 Luna', ...UNKNOWN }] };

let calls: string[];
/** Every `permissions.*` call the guide makes. */
let asked: string[];
/** Every `settings.save` the guide makes. */
let saves: Array<Record<string, unknown>>;

/** `diagReads` counts the reads of /diag/state. */
let diagReads: number;
/** Every POST under /voice/base/. */
let basePosts: string[];
/** Counts the reads of /voice/base. */
let baseReads: number;
/** Every POST /model/settings body. */
let modelPosts: unknown[];
/** How many POST /model/test the guide sends. */
let modelTests: number;
/** Every PUT /character/runtime body. */
let runtimePuts: unknown[];

/** `chatgpt`: agentd's settings are a signed-in ChatGPT subscription with no model saved, as agentd starts. */
/** `local`: GET /character/local-kernels finds Codex and DeepSeek Harness ready and Claude Code signed out. */
/** `signedOut`: the saved kernel reads product_login_required. */
/** `bridge`: harness_bridge is saved on, so the runtime's kernel (Codex) runs; `testGate`: POST /model/test answers once it resolves. */
/** `kernelsGate`: GET /character/local-kernels answers once it resolves. */
/** `base`: GET /voice/base answers this, then follows 下载 to downloading and 取消 back to absent; without it the base is not in use (another provider). */
/** `keyless`: the compatible API has no key saved. */
/** `refuse`: the shell refuses to save this setting; `down.on`: GET /diag/state answers agentd unreachable while it is set. */
function install(
  over: Partial<OnboardingOps> = {},
  opts: {
    testOk?: boolean; base?: Record<string, unknown>; tts?: Record<string, unknown>; chatgpt?: boolean; local?: boolean; signedOut?: boolean; bridge?: boolean; testGate?: Promise<void>; kernelsGate?: Promise<void>; refuse?: string; down?: { on: boolean };
    voiceTestOk?: boolean; baseDown?: boolean; diagDown?: boolean; permsFail?: boolean; compatible?: WireCatalog[]; keyless?: boolean;
  } = {},
) {
  const fake = createFakeBridge({ surface: 'onboarding', still: true });
  // The built-in engine, whose base model the voice step offers.
  void fake.settings.save({ voiceProvider: 'gsv_cpp' });
  if (opts.bridge) void fake.settings.save({ 'plugins.harness_bridge': true });
  const log = <K extends keyof OnboardingOps>(k: K) =>
    ((...a: unknown[]) => {
      calls.push(`${k}${a.length && a[0] !== undefined ? ` ${JSON.stringify(a[0])}` : ''}`);
      return (fake.onboarding[k] as (...x: unknown[]) => unknown)(...a);
    }) as OnboardingOps[K];
  const onboarding: OnboardingOps = { state: log('state'), advance: log('advance'), goto: log('goto'), skip: log('skip'), complete: log('complete'), ...over };
  const permissions = Object.fromEntries(
    Object.entries(fake.permissions).map(([k, f]) => [k, (...a: unknown[]) => (asked.push(k), k === 'status' && opts.permsFail ? Promise.reject(new Error('helper')) : (f as (...x: unknown[]) => unknown)(...a))]),
  ) as unknown as AgenticComplexBridge['permissions'];
  const settings = {
    ...fake.settings,
    save: (c: Record<string, never>) => (saves.push(c), opts.refuse && opts.refuse in c ? Promise.resolve({ error: 'not_allowed', restart: 'none' as const, notApplied: [] }) : fake.settings.save(c)),
  };
  let gptModel = '';
  const gpt = () => ({ ...MODELS, provider: 'chatgpt', chatgpt: CHATGPT, backends: { ...MODELS.backends, chatgpt: { ...MODELS.backends.chatgpt, model: gptModel } } });
  const agentd = {
    ...fake.agentd,
    request: ((method, path, body) => {
      if (method === 'POST' && path === '/model/settings') modelPosts.push(body);
      if (path === '/model/test') modelTests += 1;
      if (path === '/model/test' && opts.testGate) return opts.testGate.then(() => fake.agentd.request(method, path, body));
      if (method === 'PUT' && path === '/character/runtime') runtimePuts.push(body);
      if (path === '/voice/test' && opts.voiceTestOk === false) return Promise.resolve({ status: 200, body: { ok: false, first_audio_ms: null, total_ms: null, reason: 'bad_stream' } });
      if (path.startsWith('/voice/base')) {
        if (method === 'GET') baseReads += 1;
        if (method === 'GET' && opts.baseDown) return Promise.resolve({ status: 500, body: null, error: { code: 'internal_error', detail: 'internal_error' } });
        if (method === 'POST') basePosts.push(path);
        if (!opts.base) return Promise.resolve({ status: 200, body: { ...ABSENT, in_use: false } });
        if (path === '/voice/base/retry') opts.base = { ...opts.base, state: 'downloading', fraction: 0.25, bytes_done: 659_029_381 };
        if (path === '/voice/base/cancel') opts.base = ABSENT;
        return Promise.resolve({ status: 200, body: opts.base });
      }
      if (path === '/character/local-kernels' && (opts.local || opts.kernelsGate))
        return (opts.kernelsGate ?? Promise.resolve()).then(() => ({ status: 200, body: { kernels: opts.local ? LOCAL_KERNELS : [] } }));
      if (opts.signedOut && method === 'GET' && path === '/character/runtime')
        return fake.agentd.request(method, path, body).then((r) => ({ ...r, body: { ...(r.body as object), error: 'product_login_required' } }));
      if (opts.compatible && path === '/model/settings')
        return Promise.resolve({ status: 200, body: { ...MODELS, provider: 'compatible', backends: { ...MODELS.backends, compatible: { ...MODELS.backends.compatible, has_key: !opts.keyless } } } });
      // Each key answers its own list, the first one before the second.
      if (opts.compatible && path === '/model/catalog') return Promise.resolve({ status: 200, body: opts.compatible[Math.min(modelPosts.length, opts.compatible.length - 1)] });
      if (opts.chatgpt && path === '/model/settings') {
        if (method === 'POST' && typeof (body as { model?: unknown }).model === 'string') gptModel = (body as { model: string }).model;
        return Promise.resolve({ status: 200, body: gpt() });
      }
      if (opts.chatgpt && path === '/model/catalog') return Promise.resolve({ status: 200, body: GPT_CATALOG });
      if (opts.chatgpt && path === '/model/test' && !gptModel) return Promise.resolve({ status: 400, body: { error: 'select_model' } });
      if (path === '/model/test' && opts.testOk === false)
        return Promise.resolve({ status: 200, body: { ok: false, kernel: 'pi', provider: null, model: '', elapsed_ms: 0, tokens: null, cost_usd: null } });
      if (path !== '/diag/state') return fake.agentd.request(method, path, body);
      diagReads += 1;
      if (opts.down?.on) return Promise.resolve({ status: 0, body: null, error: { code: 'offline', detail: 'agentd is unreachable' } });
      if (opts.diagDown) return Promise.resolve({ status: 0, body: null, error: { code: 'offline', detail: 'offline' } });
      return fake.agentd.request(method, path, body).then((r) => {
        const d = r.body as { connections?: { tts?: Record<string, unknown> } };
        if (!opts.tts || !d.connections?.tts) return r;
        const tts = { ...d.connections.tts, ...opts.tts };
        return { ...r, body: { ...d, connections: { ...d.connections, tts } } };
      });
    }) as AgenticComplexBridge['agentd']['request'],
  };
  // The shell reports the bridge running once agentd started with it.
  const desktop = opts.bridge ? { ...fake.desktop, onState: ((cb) => fake.desktop.onState((st) => cb({ ...st, plugins: [...st.plugins, 'harness_bridge'] }))) as typeof fake.desktop.onState } : fake.desktop;
  window.agenticComplex = { ...fake, onboarding, permissions, settings, agentd, desktop };
}

/** `toasts`: with the shell's toast queue, where the guide's notices show. */
function mount(toasts = false) {
  const root = createRootRoute({ component: OnboardingPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(<>{toasts && <ToastHost />}<RouterProvider router={router} /></>);
}

/** In the shell, as the guide window opens it: the shell draws the top. */
async function mountInShell(query = 'still=1') {
  stubMatchMedia();
  const root = createRootRoute({ component: Layout });
  const page = createRoute({ getParentRoute: () => root, path: '/onboarding', component: OnboardingPage });
  const router = createRouter({ routeTree: root.addChildren([page]), history: createMemoryHistory({ initialEntries: [`/onboarding?${query}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return screen.findByRole('navigation', { name: '主导航' });
}

const guide = () => document.querySelector('[data-page="onboarding"]') as HTMLElement;
const step = () => guide().getAttribute('data-step');
const bar = () => within(screen.getByRole('group', { name: '首次设置操作' }));
const press = (name: string | RegExp) => fireEvent.click(bar().getByRole('button', { name }));
const roster = () => screen.findByRole('radiogroup', { name: '角色名册' });

async function toStep(n: number) {
  for (let i = Number(step()); i < n; i += 1) {
    await waitFor(() => expect(isDisabled(bar().getByRole('button', { name: '下一步' }))).toBe(false));
    press('下一步');
    await waitFor(() => expect(step()).toBe(String(i + 1)));
  }
}

beforeEach(() => {
  diagReads = 0;
  basePosts = [];
  baseReads = 0;
  modelPosts = [];
  modelTests = 0;
  runtimePuts = [];
  calls = [];
  asked = [];
  saves = [];
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete window.agenticComplex;
  pluginsReset();
  vi.unstubAllGlobals();
  window.location.hash = '';
});

/** Moves the guide's own timers (its base model's 1 s read, a change's test after 800 ms) on at once: needs fake timers. */
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe('onboarding page', () => {
  it('walks the four steps without testing a model nobody changed; 完成 is the one way out and completes to home', async () => {
    install();
    mount();
    await waitFor(() => expect(step()).toBe('1'));
    expect(screen.getByRole('tablist', { name: '首次设置的步骤' })).toBeTruthy();
    await roster();
    await toStep(2);
    await within(guide()).findByText('尚未测试');
    expect(modelTests).toBe(0);
    await toStep(4);
    expect(guide().getAttribute('aria-label')).toBe('首次设置 │ 完成');
    expect(guide().textContent).toContain('祀 已就绪');
    expect(guide().textContent).toContain('已配置');
    expect(guide().textContent?.split('已在桌面运行')).toHaveLength(2);
    expect(bar().getAllByRole('button')).toEqual([bar().getByRole('button', { name: '完成' })]);
    press('完成');
    await waitFor(() => expect(calls).toContain('complete {"destination":"home"}'));
    expect(calls.filter((c) => c.startsWith('advance'))).toEqual(['advance', 'advance', 'advance']);
  });

  it('has no back key, where Esc does nothing; a step cell returns to an earlier step', async () => {
    install();
    const nav = within(await mountInShell());
    await roster();
    expect(nav.queryByRole('button', { name: /^返回/ })).toBeNull();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(step()).toBe('1');
    await toStep(2);
    expect(nav.queryByRole('button', { name: /^返回/ })).toBeNull();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(step()).toBe('2');
    fireEvent.click(nav.getByRole('tab', { name: '01 角色' }));
    await waitFor(() => expect(step()).toBe('1'));
  });

  it('without a configured account the one 下一步 passes the step as skipped', async () => {
    install({}, { chatgpt: true, testOk: false });
    mount();
    await roster();
    await toStep(2);
    await waitFor(() => expect(within(guide()).queryByRole('button', { name: '模型' })).toBeTruthy());
    expect(bar().getAllByRole('button')).toEqual([bar().getByRole('button', { name: '跳过引导' }), bar().getByRole('button', { name: '下一步' })]);
    expect(isDisabled(bar().getByRole('button', { name: '下一步' }))).toBe(false);
    press('下一步');
    await waitFor(() => expect(step()).toBe('3'));
    expect(calls).toContain('advance {"skip":true}');
  });

  it('AI 对话 saves plugins.light_ai at once and folds the account rows and the voice step', async () => {
    install();
    mount();
    await roster();
    await toStep(2);
    const sw = await screen.findByRole('switch', { name: 'AI 对话' });
    await waitFor(() => expect(sw.getAttribute('aria-disabled')).toBeNull());
    fireEvent.click(sw);
    await waitFor(() => expect(saves).toEqual([{ 'plugins.light_ai': false }]));
    await within(guide()).findByText('开启后可设置：AI 引擎、账号、模型、测试连接');
    expect(screen.queryByRole('group', { name: '模型服务' })).toBeNull();
    await toStep(3);
    expect(guide().textContent).toContain('开启对话后可设置：角色语音输出、按住说话');
  });

  it('asks the permissions 按住说话 needs only on 声音, and reads them again when the window comes back', async () => {
    install();
    mount();
    await roster();
    await toStep(3);
    const row = await screen.findByRole('group', { name: '输入监控' });
    expect(within(row).getByText('尚未请求')).toBeTruthy();
    // One key a row: 授权 while the system has not asked, its settings page once asked here, even if the system still reads 未决定.
    expect(within(row).queryByRole('button', { name: /前往系统设置/ })).toBeNull();
    fireEvent.click(within(row).getByRole('button', { name: '授权' }));
    await waitFor(() => expect(asked).toContain('request'));
    await waitFor(() => expect(within(row).getByRole('button', { name: /前往系统设置/ })).toBeTruthy());
    expect(within(row).queryByRole('button', { name: '授权' })).toBeNull();
    expect(within(guide()).queryByRole('button', { name: '重新检测' })).toBeNull();
    const before = asked.filter((k) => k === 'status').length;
    act(() => void window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(asked.filter((k) => k === 'status').length).toBeGreaterThan(before));
  });

  it('says on 按住说话 that no microphone was found on a system without an audio input', async () => {
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { mediaDevices: Object.assign(new EventTarget(), { enumerateDevices: async () => [{ kind: 'audiooutput' }] }) }));
    install();
    mount();
    await roster();
    await toStep(3);
    const row = document.querySelector('[data-row="hk_ptt"]') as HTMLElement;
    await waitFor(() => expect(row.textContent).toContain('没有找到麦克风，按住说话无法录音。请接上麦克风，接好后这里会自动更新'));
  });

  it('offers the voice base model with its size; 下载 starts it, 取消 stops it, and a restart of the backend goes on with it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const opts: { base: Record<string, unknown> } = { base: ABSENT };
    install({}, opts);
    mount();
    await roster();
    await toStep(3);
    const row = await screen.findByRole('group', { name: '语音底模' });
    await waitFor(() => expect(row.textContent).toContain('约 2.6 GB'));
    fireEvent.click(within(row).getByRole('button', { name: '下载' }));
    await waitFor(() => expect(row.textContent).toContain('已下载 659 MB / 2.6 GB'));
    // A restarted agentd starts with the model absent.
    opts.base = ABSENT;
    await pass(1000);
    await waitFor(() => expect(basePosts).toEqual(['/voice/base/retry', '/voice/base/retry']));
    await waitFor(() => expect(within(row).getByRole('button', { name: '取消' })).toBeTruthy());
    fireEvent.click(within(row).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(within(row).getByRole('button', { name: '下载' })).toBeTruthy());
    expect(basePosts).toEqual(['/voice/base/retry', '/voice/base/retry', '/voice/base/cancel']);
  });

  it('keeps a running base download on screen through failed progress reads, says so after three, and reads on', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const opts: { base: Record<string, unknown>; baseDown?: boolean } = { base: ABSENT };
    install({}, opts);
    mount();
    render(<ToastHost />);
    await roster();
    await toStep(3);
    const row = () => screen.getByRole('group', { name: '语音底模' });
    await waitFor(() => expect(row().textContent).toContain('约 2.6 GB'));
    fireEvent.click(within(row()).getByRole('button', { name: '下载' }));
    await waitFor(() => expect(row().textContent).toContain('已下载 659 MB / 2.6 GB'));
    opts.baseDown = true;
    await pass(1000);
    await pass(1000);
    expect(screen.queryByText(/暂时读不到语音模型下载进度/)).toBeNull();
    await pass(1000);
    expect(row().textContent).toContain('已下载 659 MB / 2.6 GB');
    await screen.findByText(/暂时读不到语音模型下载进度/);
    opts.baseDown = false;
    opts.base = { ...opts.base, fraction: 0.5, bytes_done: 1_318_058_763 };
    await pass(1000);
    await waitFor(() => expect(row().textContent).toContain('已下载 1.3 GB / 2.6 GB'));
  });

  it('reads a base download whose progress keeps failing less and less often after saying so', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const opts: { base: Record<string, unknown>; baseDown?: boolean } = { base: ABSENT };
    install({}, opts);
    mount();
    await roster();
    await toStep(3);
    const row = () => screen.getByRole('group', { name: '语音底模' });
    await waitFor(() => expect(row().textContent).toContain('约 2.6 GB'));
    fireEvent.click(within(row()).getByRole('button', { name: '下载' }));
    await waitFor(() => expect(row().textContent).toContain('已下载 659 MB / 2.6 GB'));
    opts.baseDown = true;
    for (let i = 0; i < 60; i += 1) await pass(1000);
    const reads = baseReads;
    for (let i = 0; i < 60; i += 1) await pass(1000);
    expect(baseReads - reads).toBeLessThanOrEqual(2);
    expect(row().textContent).toContain('已下载 659 MB / 2.6 GB');
  });

  it('a failed voice test while the service reads ready marks the voice broken, on 声音, on 完成 and in 跳过', async () => {
    install({}, { voiceTestOk: false, tts: WIRE_TTS.ready });
    mount();
    await roster();
    await toStep(3);
    const row = () => document.querySelector('[data-row="tts"]') as HTMLElement;
    const lamp = () => row().querySelector('[data-stub="StatusLamp"]')?.getAttribute('data-tone');
    await waitFor(() => expect(lamp()).toBe(stateVisual('ok').tone));
    fireEvent.click(within(row()).getByRole('button', { name: '测试' }));
    await waitFor(() => expect(lamp()).toBe(stateVisual('broken').tone));
    press('跳过引导');
    const paper = await screen.findByRole('dialog', { name: '跳过首次设置？' });
    expect(paper.textContent).toContain('仅文字回复');
    fireEvent.click(within(paper).getByRole('button', { name: '继续设置' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '跳过首次设置？' })).toBeNull());
    await toStep(4);
    const voice = (await screen.findByText(labelOf('mute'))).parentElement as HTMLElement;
    expect(voice.querySelector('[data-stub="StatusLamp"]')?.getAttribute('data-tone')).toBe(stateVisual('broken').tone);
    expect(within(voice).getByRole('button', { name: '前往配置' })).toBeTruthy();
  });

  it('a voice down for a cause nobody knows offers to copy the diagnostics on its row, a known cause does not', async () => {
    install({}, { tts: { ...WIRE_TTS.unreachable, reason: 'brand_new_reason' } });
    const action = vi.spyOn(window.agenticComplex!.app, 'action').mockResolvedValue(undefined as never);
    mount();
    await roster();
    await toStep(3);
    const row = () => document.querySelector('[data-row="tts"]') as HTMLElement;
    await waitFor(() => expect(row().textContent).toContain('原因未知'));
    fireEvent.click(within(row()).getByRole('button', { name: '复制诊断信息' }));
    await waitFor(() => expect(action).toHaveBeenCalledWith('copy_diagnostics'));
    cleanup();
    install({}, { tts: WIRE_TTS.unreachable });
    mount();
    await roster();
    await toStep(3);
    await waitFor(() => expect(row().querySelector('[data-stub="StatusLamp"]')?.getAttribute('data-tone')).toBe(stateVisual('broken').tone));
    expect(within(row()).queryByRole('button', { name: '复制诊断信息' })).toBeNull();
  });

  it('a voice test result belongs to the character it ran for', async () => {
    window.location.hash = '#/?male=1';
    install();
    mount();
    await roster();
    await toStep(3);
    const row = () => document.querySelector('[data-row="tts"]') as HTMLElement;
    await waitFor(() => expect(within(row()).getByRole('button', { name: '测试' })).toBeTruthy());
    fireEvent.click(within(row()).getByRole('button', { name: '测试' }));
    await within(row()).findByText(/^语音正常/);
    fireEvent.click(screen.getByRole('tab', { name: '01 角色' }));
    await waitFor(() => expect(step()).toBe('1'));
    fireEvent.click(within(await roster()).getByRole('radio', { name: /^祀/ }));
    await waitFor(async () => expect(within(await roster()).getByRole('radio', { name: /^祀/ }).getAttribute('aria-checked')).toBe('true'));
    fireEvent.click(screen.getByRole('tab', { name: '03 声音' }));
    await waitFor(() => expect(row()).toBeTruthy());
    expect(within(row()).queryByText(/^语音正常/)).toBeNull();
  });

  it('a replaced API key reads its own model list', async () => {
    const list = (id: string): WireCatalog => ({ providers: [], models: [{ id, name: id, ...UNKNOWN }] });
    install({}, { compatible: [list('old-account-model'), list('new-account-model')] });
    mount();
    await roster();
    await toStep(2);
    const row = () => document.querySelector('[data-row="chatModel"]') as HTMLElement;
    const options = async () => {
      fireEvent.click(await waitFor(() => within(row()).getByRole('button', { name: '模型' })));
      const names = within(await screen.findByRole('listbox', { name: '模型' })).getAllByRole('option').map((o) => o.textContent);
      fireEvent.keyDown(screen.getByRole('listbox', { name: '模型' }), { key: 'Escape' });
      return names;
    };
    expect(await options()).toEqual(['old-account-model']);
    const key = () => document.querySelector('[data-row="apikey"]') as HTMLElement;
    fireEvent.click(within(key()).getByRole('button', { name: '更换' }));
    fireEvent.change(within(key()).getByLabelText('API Key', { selector: 'input' }), { target: { value: 'sk-other-0123456789' } });
    fireEvent.click(within(key()).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(modelPosts).toEqual([{ provider: 'compatible', api_key: 'sk-other-0123456789' }]));
    await waitFor(async () => expect(await options()).toEqual(['new-account-model']));
  });

  it('兼容 API takes its address on the 对话 step and saves it as the model service', async () => {
    install({}, { compatible: [{ providers: [], models: [] }] });
    const save = vi.spyOn(window.agenticComplex!.services, 'save');
    mount();
    await roster();
    await toStep(2);
    const row = await waitFor(() => document.querySelector('[data-row="svc_llm"]') as HTMLElement);
    const field = within(row).getByRole('textbox');
    await waitFor(() => expect(field.hasAttribute('disabled')).toBe(false));
    expect((field as HTMLInputElement).value).toBe('');
    fireEvent.change(field, { target: { value: 'http://127.0.0.1:1234/v1' } });
    fireEvent.click(within(row).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith('llm', { mode: 'url', url: 'http://127.0.0.1:1234/v1', ssh_host: '', start_script: '', command: [], cwd: '' }));
  });

  it('the address of a server on this machine connects without an API key', async () => {
    install({}, { compatible: [{ providers: [], models: [] }], keyless: true });
    const save = vi.spyOn(window.agenticComplex!.services, 'save');
    mount();
    await roster();
    await toStep(2);
    const key = () => document.querySelector('[data-row="apikey"]') as HTMLElement;
    await waitFor(() => expect(key().textContent).toContain('尚未保存'));
    const row = within(document.querySelector('[data-row="svc_llm"]') as HTMLElement);
    await waitFor(() => expect(isDisabled(row.getByRole('textbox'))).toBe(false));
    fireEvent.change(row.getByRole('textbox'), { target: { value: 'http://127.0.0.1:11434/v1' } });
    fireEvent.click(row.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith('llm', { mode: 'url', url: 'http://127.0.0.1:11434/v1', ssh_host: '', start_script: '', command: [], cwd: '' }));
    expect(runtimePuts).toEqual([{ auth_source: 'local_no_auth' }]);
    await waitFor(() => expect(key().textContent).toContain('本机连接无需配置密钥'));
    expect(within(key()).queryByRole('textbox')).toBeNull();
  });

  it('another provider than the compatible API goes back to an API key', async () => {
    install({}, { compatible: [{ providers: [], models: [] }], keyless: true });
    const request = window.agenticComplex!.agentd.request;
    window.agenticComplex!.agentd.request = ((method, path, body) =>
      request(method, path, body).then((r) => (method === 'GET' && path === '/character/runtime' ? { ...r, body: { ...(r.body as object), auth_source: 'local_no_auth' } } : r))) as typeof request;
    mount();
    await roster();
    await toStep(2);
    await waitFor(() => expect(document.querySelector('[data-row="apikey"]')?.textContent).toContain('本机连接无需配置密钥'));
    fireEvent.click(await screen.findByRole('button', { name: '模型提供方' }));
    fireEvent.click(await screen.findByRole('option', { name: 'DeepSeek' }));
    await waitFor(() => expect(runtimePuts).toEqual([{ auth_source: 'api_key' }]));
    expect(modelPosts).toEqual([{ provider: 'deepseek' }]);
  });

  it('a kernel of this machine offers 应用默认 and its levels', async () => {
    install({}, { local: true, bridge: true });
    mount();
    await roster();
    await toStep(2);
    fireEvent.click(await screen.findByRole('button', { name: '思考强度' }));
    const names = within(await screen.findByRole('listbox', { name: '思考强度' })).getAllByRole('option').map((o) => o.textContent);
    expect(names[0]).toBe('应用默认');
    expect(names).toContain('高 High');
  });

  it("lists the providers of Pi's catalog after the main ones, each once, and saves the picked one", async () => {
    install();
    mount();
    await roster();
    await toStep(2);
    fireEvent.click(await screen.findByRole('button', { name: '模型提供方' }));
    const list = within(await screen.findByRole('listbox', { name: '模型提供方' }));
    fireEvent.click(await list.findByRole('option', { name: 'Groq' }));
    const names = list.queryAllByRole('option').map((o) => o.textContent);
    expect(new Set(names).size).toBe(names.length);
    await waitFor(() => expect(modelPosts).toEqual([{ provider: 'pi_catalog', pi_provider: 'groq' }]));
  });

  it('完成 does not call 对话 configured while the background service is down', async () => {
    const opts = { diagDown: false };
    install({}, opts);
    mount();
    await roster();
    await toStep(4);
    await waitFor(() => expect(guide().textContent).toContain('已配置'));
    opts.diagDown = true;
    act(() => void window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(guide().textContent).not.toContain('已配置'));
    expect(within(guide()).getAllByRole('button', { name: '前往配置' }).length).toBeGreaterThan(0);
  });

  it('按住说话 is not called ready on 完成 or in 跳过 while its permissions are unread', async () => {
    install({}, { permsFail: true });
    mount();
    await roster();
    await toStep(3);
    press('跳过引导');
    const paper = await screen.findByRole('dialog', { name: '跳过首次设置？' });
    expect(paper.textContent).not.toContain('按住说话权限已就绪');
    fireEvent.click(within(paper).getByRole('button', { name: '继续设置' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '跳过首次设置？' })).toBeNull());
    await toStep(4);
    const row = (await screen.findByText('按住说话')).parentElement as HTMLElement;
    expect(row.textContent).not.toContain('已就绪');
    expect(within(row).getByRole('button', { name: '前往授权' })).toBeTruthy();
  });

  it('picking a ChatGPT model saves it and tests it once by itself; a result belongs to that model', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    install({}, { chatgpt: true });
    mount();
    await roster();
    await toStep(2);
    const row = () => document.querySelector('[data-row="chatModel"]') as HTMLElement;
    const pick = async (name: string) => {
      await waitFor(() => expect(within(row()).getByRole('button', { name: '模型' })).toBeTruthy());
      fireEvent.click(within(row()).getByRole('button', { name: '模型' }));
      fireEvent.click(within(await screen.findByRole('listbox', { name: '模型' })).getByRole('option', { name }));
    };
    await pick('GPT-6.2 Sol');
    await waitFor(() => expect(modelPosts).toContainEqual(expect.objectContaining({ provider: 'chatgpt', model: 'gpt-6.2-sol' })));
    expect(isDisabled(bar().getByRole('button', { name: '下一步' }))).toBe(false);
    await pass(800);
    await within(guide()).findByText(/^已连接 │ 耗时/);
    expect(modelTests).toBe(1);
    await pick('GPT-6 Luna');
    await waitFor(() => expect(modelPosts).toContainEqual(expect.objectContaining({ model: 'gpt-6-luna' })));
    await within(guide()).findByText('尚未测试');
    await pass(800);
    await waitFor(() => expect(modelTests).toBe(2));
  });

  it('drops a 测试 answer that comes back after the service changed', async () => {
    let open = () => {};
    install({}, { testGate: new Promise<void>((r) => (open = r)) });
    mount();
    await roster();
    await toStep(2);
    await within(guide()).findByText('尚未测试');
    fireEvent.click(within(guide()).getByRole('button', { name: '测试' }));
    await within(guide()).findByText('连接测试中…');
    fireEvent.click(screen.getByRole('button', { name: '模型提供方' }));
    fireEvent.click(within(screen.getByRole('listbox', { name: '模型提供方' })).getByRole('option', { name: 'OpenAI API' }));
    await waitFor(() => expect(modelPosts).toEqual([{ provider: 'openai' }]));
    await act(async () => open());
    await act(async () => {});
    expect(within(guide()).queryByText(/^已连接 │ 耗时/)).toBeNull();
  });

  it('a saved local kernel that is not signed in leaves 对话 unconfigured and offers 登录', async () => {
    install({}, { bridge: true, signedOut: true });
    mount();
    await roster();
    await toStep(2);
    await screen.findByRole('group', { name: '登录' });
    expect(document.querySelector('[data-row="svc"]')).toBeNull();
    press('下一步');
    await waitFor(() => expect(step()).toBe('3'));
    expect(calls).toContain('advance {"skip":true}');
  });

  it('a kernel of this machine takes over 对话: its runtime without the last kernel’s model, the bridge, and back to Pi', async () => {
    install({}, { local: true });
    mount();
    await roster();
    await toStep(2);
    const kernels = await screen.findByRole('radiogroup', { name: 'AI 引擎' });
    const pick = async (name: string) => {
      const cell = within(kernels).getByRole('radio', { name: new RegExp(`^${name.replace(/[()（）]/g, '.')}`) });
      await waitFor(() => expect(cell.hasAttribute('disabled')).toBe(false));
      fireEvent.click(cell);
    };
    await pick('DeepSeek Harness');
    const own = { provider: '', model: '', effort: null };
    await waitFor(() =>
      expect(runtimePuts).toEqual([{ ...own, backend: 'acp', runtime_source: 'local', auth_source: 'existing_login', acp_agent: 'deepseek-harness', acp_launcher: 'local' }]),
    );
    await waitFor(() => expect(saves).toContainEqual({ 'plugins.harness_bridge': true }));
    expect(document.querySelector('[data-row="svc"]')).toBeNull();
    await pick('Pi（内置）');
    await waitFor(() => expect(runtimePuts.at(-1)).toEqual({ ...own, backend: 'pi', runtime_source: 'bundled', auth_source: 'existing_login' }));
    await waitFor(() => expect(saves).toContainEqual({ 'plugins.harness_bridge': false }));
    await waitFor(() => expect(document.querySelector('[data-row="svc"]')).toBeTruthy());
  });

  it('takes no second kernel while the first pick is still saving, so the bridge cannot stay on under Pi', async () => {
    install({}, { local: true });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const agentd = window.agenticComplex!.agentd;
    const request = agentd.request;
    agentd.request = ((method, path, body) =>
      method === 'PUT' && path === '/character/runtime' && runtimePuts.length === 0 ? held.then(() => request(method, path, body)) : request(method, path, body)) as typeof request;
    mount();
    await roster();
    await toStep(2);
    const kernels = await screen.findByRole('radiogroup', { name: 'AI 引擎' });
    const cell = (name: RegExp) => within(kernels).getByRole('radio', { name });
    await waitFor(() => expect(cell(/^DeepSeek Harness/).hasAttribute('disabled')).toBe(false));
    fireEvent.click(cell(/^DeepSeek Harness/));
    await waitFor(() => expect(cell(/^Pi/).hasAttribute('disabled')).toBe(true));
    fireEvent.click(cell(/^Pi/));
    release();
    await waitFor(() => expect(saves).toContainEqual({ 'plugins.harness_bridge': true }));
    expect(runtimePuts).toEqual([expect.objectContaining({ backend: 'acp' })]);
  });

  it('a kernel signed out on this machine is signed in by the app', async () => {
    install({}, { local: true });
    mount();
    await roster();
    await toStep(2);
    const cell = within(await screen.findByRole('radiogroup', { name: 'AI 引擎' })).getByRole('radio', { name: /^Claude Code/ });
    await waitFor(() => expect(cell.hasAttribute('disabled')).toBe(false));
    fireEvent.click(cell);
    await waitFor(() => expect(runtimePuts).toEqual([expect.objectContaining({ backend: 'claude', auth_source: 'product_login' })]));
  });

  it('a kernel ready on this machine says it uses the login there, and under the kernels a line says where chat goes and who bills it', async () => {
    install({}, { local: true });
    mount();
    await roster();
    await toStep(2);
    const kernels = await screen.findByRole('radiogroup', { name: 'AI 引擎' });
    const cell = (name: RegExp) => within(kernels).getByRole('radio', { name });
    await waitFor(() => expect(cell(/^Codex/).textContent).toContain('可用 │ 使用本机已登录的账号'));
    expect(cell(/^DeepSeek Harness/).textContent).toContain('可用 │ 使用本机已登录的账号');
    expect(cell(/^Claude Code/).textContent).not.toContain('本机已登录');
    expect(kernels.nextElementSibling?.textContent).toContain('对话发给下面接入的模型服务，花费由你接入的账号承担：用订阅额度，或按用量付费');
  });

  it('drops an API key typed for one service when another is picked, so it is never saved for that one', async () => {
    install();
    mount();
    await roster();
    await toStep(2);
    const key = () => document.querySelector('[data-row="apikey"]') as HTMLElement;
    await waitFor(() => expect(within(key()).getByRole('button', { name: '更换' })).toBeTruthy());
    fireEvent.click(within(key()).getByRole('button', { name: '更换' }));
    fireEvent.change(within(key()).getByLabelText('API Key', { selector: 'input' }), { target: { value: 'sk-ant-0123456789' } });
    fireEvent.click(screen.getByRole('button', { name: '模型提供方' }));
    fireEvent.click(within(screen.getByRole('listbox', { name: '模型提供方' })).getByRole('option', { name: 'OpenAI API' }));
    await waitFor(() => expect(modelPosts).toEqual([{ provider: 'openai' }]));
    const field = within(key()).getByLabelText('API Key', { selector: 'input' }) as HTMLInputElement;
    expect(field.value).toBe('');
    fireEvent.click(within(key()).getByRole('button', { name: '保存' }));
    await act(async () => {});
    expect(modelPosts).toEqual([{ provider: 'openai' }]);
  });

  it('with the voice plug-in off 声音 offers no 按住说话 rows, and 完成 and 跳过 do not call it ready', async () => {
    install();
    const shell = window.agenticComplex!;
    const onState = shell.desktop.onState;
    shell.desktop = { ...shell.desktop, onState: (cb) => onState((s) => cb({ ...s, plugins: s.plugins.filter((p) => p !== 'voice') })) };
    mount();
    await roster();
    await toStep(3);
    expect(guide().textContent).toContain('在「功能」中开启「语音」后可设置：角色语音输出、按住说话');
    expect(screen.queryByRole('group', { name: '按住说话' })).toBeNull();
    press('跳过引导');
    const paper = await screen.findByRole('dialog', { name: '跳过首次设置？' });
    expect(paper.textContent).toContain('按住说话暂未启用');
    fireEvent.click(within(paper).getByRole('button', { name: '继续设置' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '跳过首次设置？' })).toBeNull());
    await toStep(4);
    const row = (await screen.findByText('按住说话')).parentElement as HTMLElement;
    expect(row.textContent).toContain('语音未开启');
  });

  it('shows a failed completion in the bar and stays on 完成', async () => {
    const failed = async (): Promise<OnboardingState> => ({ ...(await createFakeBridge({ surface: 'onboarding', still: true }).onboarding.state()), step: 4, completionError: '配置没有存上' });
    install({ complete: failed });
    mount();
    await roster();
    await toStep(4);
    press('完成');
    await waitFor(() => expect(bar().getByRole('alert').textContent).toBe('配置没有存上'));
    expect(step()).toBe('4');
  });

  it('a kernel whose bridge the shell refuses goes back to Pi and is not tested', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    install({}, { local: true, refuse: 'plugins.harness_bridge' });
    mount();
    await roster();
    await toStep(2);
    const cell = within(await screen.findByRole('radiogroup', { name: 'AI 引擎' })).getByRole('radio', { name: /^Codex/ });
    await waitFor(() => expect(cell.hasAttribute('disabled')).toBe(false));
    fireEvent.click(cell);
    await waitFor(() => expect(saves).toContainEqual({ 'plugins.harness_bridge': true }));
    await waitFor(() => expect(runtimePuts.at(-1)).toEqual({ provider: '', model: '', effort: null, backend: 'pi', runtime_source: 'bundled', auth_source: 'existing_login' }));
    await pass(800);
    expect(modelTests).toBe(0);
  });

  it('a 测试 pressed before a change’s own test runs is the only one sent', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    install({}, { chatgpt: true });
    mount();
    await roster();
    await toStep(2);
    const row = () => document.querySelector('[data-row="chatModel"]') as HTMLElement;
    await waitFor(() => expect(within(row()).getByRole('button', { name: '模型' })).toBeTruthy());
    fireEvent.click(within(row()).getByRole('button', { name: '模型' }));
    fireEvent.click(within(await screen.findByRole('listbox', { name: '模型' })).getByRole('option', { name: 'GPT-6.2 Sol' }));
    await waitFor(() => expect(modelPosts).toContainEqual(expect.objectContaining({ model: 'gpt-6.2-sol' })));
    fireEvent.click(within(guide()).getByRole('button', { name: '测试' }));
    await within(guide()).findByText(/^已连接 │ 耗时/);
    await pass(800);
    expect(modelTests).toBe(1);
  });

  it('with the background service gone 对话 is not called configured', async () => {
    const down = { on: false };
    install({}, { down });
    mount();
    await roster();
    await toStep(2);
    await within(guide()).findByText('尚未测试');
    down.on = true;
    act(() => void window.dispatchEvent(new Event('focus')));
    await within(guide()).findAllByText('后台服务未运行');
    press('下一步');
    await waitFor(() => expect(step()).toBe('3'));
    expect(calls).toContain('advance {"skip":true}');
  });

  it('says which kernel 对话 now runs on after a pick, with 撤销 back to the last one', async () => {
    install({}, { local: true });
    mount(true);
    await roster();
    await toStep(2);
    const cell = within(await screen.findByRole('radiogroup', { name: 'AI 引擎' })).getByRole('radio', { name: /^Codex/ });
    await waitFor(() => expect(cell.hasAttribute('disabled')).toBe(false));
    fireEvent.click(cell);
    const note = (await screen.findByText(/已将 AI 引擎切换为 Codex/)).closest('[role="status"],[role="alert"]') as HTMLElement;
    fireEvent.click(within(note).getByRole('button', { name: '撤销' }));
    await waitFor(() => expect(runtimePuts.at(-1)).toEqual(expect.objectContaining({ backend: 'pi' })));
  });

  it('完成 follows a voice agentd is still checking until it settles', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const tts: Record<string, unknown> = { provider: 'local-gsv', state: 'probing', reason: null };
    install({}, { tts });
    mount();
    await roster();
    await toStep(4);
    const row = () => (screen.getByText('角色语音输出', { selector: 'span' }).parentElement as HTMLElement);
    await waitFor(() => expect(row().textContent).toContain('检测中'));
    tts.state = 'ready';
    await pass(2000);
    await waitFor(() => expect(row().textContent).not.toContain('检测中'));
  });

  it('stops reading a voice agentd keeps checking after five minutes, and reads it again when the window comes back', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    install({}, { tts: { provider: 'local-gsv', state: 'unknown', reason: null } });
    mount();
    await roster();
    for (let i = 0; i < 31; i += 1) await pass(10_000);
    const reads = diagReads;
    for (let i = 0; i < 6; i += 1) await pass(10_000);
    expect(diagReads).toBe(reads);
    act(() => void window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(diagReads).toBe(reads + 1));
  });

  it('sizes 角色语音输出’s two options to their words, not to the fixed width that cuts the longer one', async () => {
    install();
    mount();
    await roster();
    await toStep(3);
    const seg = await screen.findByRole('radiogroup', { name: '角色语音输出' });
    expect(seg.style.width).toBe('auto');
  });

  it('opened by address in the main window, says the guide has its own window and opens it from there', async () => {
    install({ state: () => Promise.reject({ code: 'op_not_allowed', detail: 'onboarding.state' }) });
    const actions: string[] = [];
    const shell = window.agenticComplex!;
    window.agenticComplex = { ...shell, surface: 'main', app: { ...shell.app, action: async (name) => void actions.push(name) } };
    mount();
    await screen.findByText('首次设置在单独的窗口里进行，这里打不开。点「重新运行首次设置」打开它。');
    expect(guide().textContent).not.toContain('暂不支持');
    expect(calls).not.toContain('state');
    fireEvent.click(within(guide()).getByRole('button', { name: '重新运行首次设置' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: '重新运行首次设置？' })).getByRole('button', { name: '开始' }));
    await waitFor(() => expect(actions).toEqual(['open_onboarding']));
  });

  it('reads an unreadable guide as an error with retry', async () => {
    let fail = true;
    install({
      state: async () => {
        if (fail) throw { code: 'offline', detail: '' };
        return createFakeBridge({ surface: 'onboarding', still: true }).onboarding.state();
      },
    });
    mount();
    const alert = await within(document.body).findByText('这一步未能完成：本窗口暂时连不上应用。请重试；仍失败时请退出并重新打开应用。');
    fail = false;
    fireEvent.click(within(alert.closest('[role="alert"]') as HTMLElement).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(step()).toBe('1'));
  });
});
