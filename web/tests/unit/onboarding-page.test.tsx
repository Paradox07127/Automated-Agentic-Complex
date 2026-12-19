// First-run guide (pages/onboarding): 角色 → 对话 → 声音 → 完成 over the bridge's onboarding ops, each row saving the settings page's value.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, OnboardingOps, OnboardingState } from '../../src/bridge/protocol';
import { OnboardingPage } from '../../src/pages/onboarding/Page';
import { createQueryClient } from '../../src/data/queryClient';
import { CHATGPT, MODELS } from '../../src/mock/fixtures/modelSettings';
import type { WireCatalog } from '../../src/pages/settings/wire';
import { Layout } from '../../src/shell/Layout';
import { setRunningPlugins } from '../../src/shell/plugins';
import { stubMatchMedia } from './mediaStub';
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
function install(
  over: Partial<OnboardingOps> = {},
  opts: { testOk?: boolean; base?: Record<string, unknown>; tts?: Record<string, unknown>; chatgpt?: boolean; local?: boolean; signedOut?: boolean; bridge?: boolean; testGate?: Promise<void>; kernelsGate?: Promise<void>; accountFails?: boolean } = {},
) {
  const fake = createFakeBridge({ surface: 'onboarding', still: true });
  if (opts.bridge) void fake.settings.save({ 'plugins.harness_bridge': true });
  const log = <K extends keyof OnboardingOps>(k: K) =>
    ((...a: unknown[]) => {
      calls.push(`${k}${a.length && a[0] !== undefined ? ` ${JSON.stringify(a[0])}` : ''}`);
      return (fake.onboarding[k] as (...x: unknown[]) => unknown)(...a);
    }) as OnboardingOps[K];
  const onboarding: OnboardingOps = { state: log('state'), advance: log('advance'), back: log('back'), goto: log('goto'), skip: log('skip'), complete: log('complete'), ...over };
  const permissions = Object.fromEntries(
    Object.entries(fake.permissions).map(([k, f]) => [k, (...a: unknown[]) => (asked.push(k), (f as (...x: unknown[]) => unknown)(...a))]),
  ) as unknown as AgenticComplexBridge['permissions'];
  const settings = { ...fake.settings, save: (c: Record<string, never>) => (saves.push(c), fake.settings.save(c)) };
  let gptModel = '';
  const gpt = () => ({ ...MODELS, provider: 'chatgpt', chatgpt: CHATGPT, backends: { ...MODELS.backends, chatgpt: { ...MODELS.backends.chatgpt, model: gptModel } } });
  const agentd = {
    ...fake.agentd,
    request: ((method, path, body) => {
      if (method === 'POST' && path === '/model/settings') modelPosts.push(body);
      if (path === '/model/test') modelTests += 1;
      if (path === '/model/test' && opts.testGate) return opts.testGate.then(() => fake.agentd.request(method, path, body));
      if (method === 'PUT' && path === '/character/runtime') runtimePuts.push(body);
      if (path.startsWith('/voice/base')) {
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
      if (opts.accountFails && method === 'GET' && path === '/model/settings')
        return Promise.resolve({ status: 500, body: null, error: { code: 'internal_error', detail: 'internal_error' } });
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

function mount() {
  const root = createRootRoute({ component: OnboardingPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(<RouterProvider router={router} />);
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
    await waitFor(() => expect(bar().getByRole('button', { name: '下一步' })).toHaveProperty('disabled', false));
    press('下一步');
    await waitFor(() => expect(step()).toBe(String(i + 1)));
  }
}

beforeEach(() => {
  diagReads = 0;
  basePosts = [];
  modelPosts = [];
  modelTests = 0;
  runtimePuts = [];
  calls = [];
  asked = [];
  saves = [];
});

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  pluginsReset();
});

describe('onboarding page', () => {
  it('walks the four steps without testing a model nobody changed; 完成 is the one way out and completes to home', async () => {
    install();
    mount();
    await waitFor(() => expect(step()).toBe('1'));
    expect(screen.getByRole('tablist', { name: '首次设置的步骤' })).toBeTruthy();
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['角色', '对话', '声音', '完成']);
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

  it('the bar counts the steps; the shell draws the top: the step cells in its tab slot, the round key goes back one step, and from 角色 asks to leave for 主页', async () => {
    install();
    const nav = await mountInShell();
    await roster();
    expect(guide().querySelector('header')).toBeNull();
    expect(nav.querySelector('[data-slot="tabs"]')!.contains(screen.getByRole('tablist', { name: '首次设置的步骤' }))).toBe(true);
    expect(bar().getByText('第 1 步，共 4 步')).toBeTruthy();
    const top = () => within(nav);
    expect(top().queryByRole('button', { name: '返回角色' })).toBeNull();
    fireEvent.click(top().getByRole('button', { name: '返回主页' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: '跳过首次设置？' })).getByRole('button', { name: '继续设置' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '跳过首次设置？' })).toBeNull());
    expect(step()).toBe('1');
    await toStep(2);
    expect(bar().getByText('第 2 步，共 4 步')).toBeTruthy();
    fireEvent.click(top().getByRole('button', { name: '返回角色' }));
    await waitFor(() => expect(step()).toBe('1'));
    expect(calls).toContain('back');
  });

  it('is dark in the light theme too, its top and edge ornaments with it', async () => {
    document.documentElement.dataset.kit = '';
    install();
    const nav = await mountInShell('still=1&theme=light');
    await roster();
    expect(nav.closest('[data-theme]')?.getAttribute('data-theme')).toBe('dark');
    const deco = document.querySelector<HTMLElement>('[data-stub="DecoLayer"]')!;
    expect(deco.dataset.tone).toBe('dark');
    expect(deco.closest('[data-theme]')?.getAttribute('data-theme')).toBe('dark');
    delete document.documentElement.dataset.kit;
  });

  it('角色 saves the graphics quality with the roster', async () => {
    install();
    mount();
    await roster();
    const row = await screen.findByRole('group', { name: '画质' });
    fireEvent.click(within(row).getByRole('button', { name: '画质总档' }));
    fireEvent.click(within(await screen.findByRole('listbox', { name: '画质总档' })).getByRole('option', { name: /^低/ }));
    await waitFor(() => expect(saves).toContainEqual({ 'rnd.quality': 'low' }));
  });

  it('without a configured account the one 下一步 passes the step as skipped', async () => {
    install({}, { chatgpt: true, testOk: false });
    mount();
    await roster();
    await toStep(2);
    await waitFor(() => expect(within(guide()).queryByRole('button', { name: '模型' })).toBeTruthy());
    expect(bar().getAllByRole('button')).toEqual([bar().getByRole('button', { name: '跳过引导' }), bar().getByRole('button', { name: '下一步' })]);
    expect(bar().getByRole('button', { name: '下一步' })).toHaveProperty('disabled', false);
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
    await within(guide()).findByText('开启后可设置：内核、账号、模型、测试连接');
    expect(screen.queryByRole('group', { name: '模型服务' })).toBeNull();
    await toStep(3);
    expect(guide().textContent).toContain('开启对话后可设置：角色语音输出、按住说话');
  });

  it('offers no 重启后台服务 on AI 对话 while it waits for a restart', async () => {
    install();
    mount();
    await roster();
    await toStep(2);
    const sw = await screen.findByRole('switch', { name: 'AI 对话' });
    await waitFor(() => expect(sw.getAttribute('aria-disabled')).toBeNull());
    fireEvent.click(sw);
    await waitFor(() => expect(saves).toEqual([{ 'plugins.light_ai': false }]));
    fireEvent.click(screen.getByRole('switch', { name: 'AI 对话' }));
    await waitFor(() => expect(saves).toHaveLength(2));
    // As the shell reports before the backend restarted into it.
    act(() => setRunningPlugins({ light_ai: false }));
    await within(guide()).findByText(/重启后台服务后生效/);
    expect(within(guide()).queryByRole('button', { name: '重启后台服务' })).toBeNull();
  });

  it('a step cell jumps there; Q goes back', async () => {
    install();
    mount();
    await roster();
    fireEvent.click(screen.getByRole('tab', { name: '03 声音' }));
    await waitFor(() => expect(step()).toBe('3'));
    expect(calls).toContain('goto 3');
    fireEvent.keyDown(window, { key: 'q' });
    await waitFor(() => expect(step()).toBe('2'));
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

  it('offers the voice base model with its size; 下载 starts it, 取消 stops it, and a restart of the backend goes on with it', async () => {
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
    await waitFor(() => expect(basePosts).toEqual(['/voice/base/retry', '/voice/base/retry']), { timeout: 3000 });
    await waitFor(() => expect(within(row).getByRole('button', { name: '取消' })).toBeTruthy());
    fireEvent.click(within(row).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(within(row).getByRole('button', { name: '下载' })).toBeTruthy());
    expect(basePosts).toEqual(['/voice/base/retry', '/voice/base/retry', '/voice/base/cancel']);
  });

  it('shows the voice provider instead while it needs no voice base model', async () => {
    install();
    mount();
    await roster();
    await toStep(3);
    await screen.findByRole('group', { name: '语音状态' });
    expect(screen.queryByRole('group', { name: '语音底模' })).toBeNull();
    expect(basePosts).toEqual([]);
  });

  it('a failed 测试 makes 下一步 skip 对话 even with an account and a model saved', async () => {
    install({}, { testOk: false });
    mount();
    await roster();
    await toStep(2);
    await within(guide()).findByText('尚未测试');
    fireEvent.click(within(guide()).getByRole('button', { name: '测试' }));
    await within(guide()).findByText('连接失败：模型未响应');
    expect(bar().getByRole('button', { name: '下一步' })).toHaveProperty('disabled', false);
    press('下一步');
    await waitFor(() => expect(step()).toBe('3'));
    expect(calls).toContain('advance {"skip":true}');
  });

  it('picking a ChatGPT model saves it and tests it once by itself; a result belongs to that model', async () => {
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
    expect(bar().getByRole('button', { name: '下一步' })).toHaveProperty('disabled', false);
    await within(guide()).findByText(/^已连接 │ 耗时/, {}, { timeout: 3000 });
    expect(modelTests).toBe(1);
    await pick('GPT-6 Luna');
    await waitFor(() => expect(modelPosts).toContainEqual(expect.objectContaining({ model: 'gpt-6-luna' })));
    await within(guide()).findByText('尚未测试');
    await waitFor(() => expect(modelTests).toBe(2), { timeout: 3000 });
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

  it('names each kernel of this machine 检测中… until they are read, then whether it can be used', async () => {
    let answer = () => {};
    install({}, { local: true, kernelsGate: new Promise<void>((r) => (answer = r)) });
    mount();
    await roster();
    await toStep(2);
    const kernels = await screen.findByRole('radiogroup', { name: '内核' });
    const cell = (name: string) => within(kernels).getByRole('radio', { name: new RegExp(`^${name}`) });
    await waitFor(() => expect(cell('Codex').textContent).toContain('检测中…'));
    await act(async () => answer());
    await waitFor(() => expect(cell('Codex').textContent).toContain('可用'));
    expect(cell('Claude Code').textContent).toContain('未登录');
    expect(cell('Codex').hasAttribute('disabled')).toBe(false);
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
    const kernels = await screen.findByRole('radiogroup', { name: '内核' });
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

  it('a kernel of this machine that can run offers its own 模型 and 思考强度', async () => {
    install({}, { bridge: true });
    mount();
    await roster();
    await toStep(2);
    await screen.findByRole('group', { name: '模型' });
    await screen.findByRole('group', { name: '思考强度' });
    expect(document.querySelector('[data-row="svc"]')).toBeNull();
  });

  it('a kernel signed out on this machine is signed in by the app', async () => {
    install({}, { local: true });
    mount();
    await roster();
    await toStep(2);
    const cell = within(await screen.findByRole('radiogroup', { name: '内核' })).getByRole('radio', { name: /^Claude Code/ });
    await waitFor(() => expect(cell.hasAttribute('disabled')).toBe(false));
    fireEvent.click(cell);
    await waitFor(() => expect(runtimePuts).toEqual([expect.objectContaining({ backend: 'claude', auth_source: 'product_login' })]));
  });

  it('a failed account read keeps Pi read-only but not a kernel of this machine', async () => {
    install({}, { local: true, accountFails: true });
    mount();
    await roster();
    await toStep(2);
    await within(guide()).findByText('未能读取账号配置，账号配置暂为只读');
    const cell = within(await screen.findByRole('radiogroup', { name: '内核' })).getByRole('radio', { name: /^Codex/ });
    await waitFor(() => expect(cell.hasAttribute('disabled')).toBe(false));
    fireEvent.click(cell);
    await waitFor(() => expect(runtimePuts).toEqual([expect.objectContaining({ backend: 'codex', runtime_source: 'local', auth_source: 'existing_login' })]));
    await waitFor(() => expect(within(guide()).queryByText('未能读取账号配置，账号配置暂为只读')).toBeNull());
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

  it('完成 says 仅文字回复 for her voice once 声音 picked 仅显示文字', async () => {
    install({}, { tts: { state: 'ready', reason: null, provider: 'local-gsv' } });
    mount();
    await roster();
    await toStep(3);
    fireEvent.click(await screen.findByRole('radio', { name: '仅显示文字' }));
    await toStep(4);
    const row = (await screen.findByText('角色语音输出')).parentElement as HTMLElement;
    await waitFor(() => expect(row.textContent).toContain('仅文字回复'));
  });

  it.each([
    ['a voice whose base model is not downloaded', { state: 'cold', reason: 'base_absent', provider: 'local-gsv' }, false],
    ['a muted voice', { state: 'ready', reason: null, provider: 'local-gsv' }, true],
  ])('跳过引导 counts %s as 仅文字回复', async (_, tts, mute) => {
    install({}, { tts });
    mount();
    await roster();
    await toStep(3);
    if (mute) {
      const text = await screen.findByRole('radio', { name: '仅显示文字' });
      fireEvent.click(text);
      await waitFor(() => expect(text.getAttribute('aria-checked')).toBe('true'));
    }
    press('跳过引导');
    const paper = await screen.findByRole('dialog', { name: '跳过首次设置？' });
    expect(paper.textContent).toContain('对话已启用');
    expect(paper.textContent).toContain('仅文字回复');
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
    expect(screen.queryByRole('group', { name: '按住语音输入' })).toBeNull();
    press('跳过引导');
    const paper = await screen.findByRole('dialog', { name: '跳过首次设置？' });
    expect(paper.textContent).toContain('按住语音输入暂未启用');
    fireEvent.click(within(paper).getByRole('button', { name: '继续设置' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '跳过首次设置？' })).toBeNull());
    await toStep(4);
    const row = (await screen.findByText('按住语音输入')).parentElement as HTMLElement;
    expect(row.textContent).toContain('语音未开启');
  });

  it('跳过引导 asks on white paper, then ends the guide', async () => {
    install();
    mount();
    await waitFor(() => expect(step()).toBe('1'));
    press('跳过引导');
    const paper = await screen.findByRole('dialog', { name: '跳过首次设置？' });
    fireEvent.click(within(paper).getByRole('button', { name: '跳过' }));
    await waitFor(() => expect(calls).toContain('skip'));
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

  it('says it is loading while the guide state is on its way', async () => {
    install({ state: () => new Promise<OnboardingState>(() => {}) });
    mount();
    expect(await screen.findByText('正在加载首次设置…')).toBeTruthy();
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
    const alert = await within(document.body).findByText('未能连接应用主进程，请重试');
    fail = false;
    fireEvent.click(within(alert.closest('[role="alert"]') as HTMLElement).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(step()).toBe('1'));
  });
});
