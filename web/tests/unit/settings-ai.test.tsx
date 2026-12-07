// Settings › AI: one tab for who answers, whose account and which model, under one 「AI 对话」 switch.
import type { ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { PERMISSIONS, WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { runtimeView, SettingsCtx, useSettings, type RuntimeView, type SettingsCtxValue } from '../../src/pages/settings/ctx';
import { diagView } from '../../src/pages/settings/diag';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import { PiSections } from '../../src/pages/settings/groups/Model';
import { useSettingsModel, type ModelInit, type SettingsModel } from '../../src/pages/settings/model';
import type { Native } from '../../src/pages/settings/native';
import { SettingsPage } from '../../src/pages/settings/Page';
import { groupOf, searchSettings } from '../../src/pages/settings/registry';
import type { WireModelSettings } from '../../src/pages/settings/wire';
import { CHATGPT } from '../../src/mock/fixtures/modelSettings';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

let native: Native;
let models: WireModelSettings;

function Harness({ children, runtime, init = {} }: { children: ReactNode; runtime: RuntimeView; init?: ModelInit }) {
  const model = useSettingsModel(init, { native, runtime: runtime.wire, models });
  const ctx: SettingsCtxValue = {
    model,
    ro: false,
    agentdOff: false,
    hl: null,
    demo: null,
    item: null,
    caps: window.agenticComplex!.capabilities,
    native,
    runtime,
    runtimeChecking: false,
    recheckRuntime: async () => runtime,
    models,
    diag: diagView(null),
    blacklist: null,
    scopes: [],
    reload: () => {},
    perms: PERMISSIONS,
    recheckPerms: async () => 'denied',
    goRow: () => {},
    goPage: () => {},
  };
  return (
    <SettingsCtx.Provider value={ctx}>
      {children}
      {model.toast && <output data-testid="toast">{model.toast.message}</output>}
    </SettingsCtx.Provider>
  );
}

const codex = () => runtimeView(WIRE_RUNTIME);
const piRuntime = () => runtimeView({ ...WIRE_RUNTIME, backend: 'pi', provider: 'anthropic', auth_source: 'api_key' } as WireRuntimePublic);
const row = (id: string) => document.querySelector(`[data-row="${id}"]`);
const click = (el: Element) => act(async () => void fireEvent.click(el));

beforeEach(async () => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  native = await demoNative(null);
  models = (await window.agenticComplex.agentd.request<WireModelSettings>('GET', '/model/settings')).body as WireModelSettings;
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

describe('settings › AI › 用谁的账号', () => {
  it('shows only the picked kernel\'s credential section: Codex its 账号来源, Pi its provider and key', () => {
    render(
      <Harness runtime={codex()}>
        <KernelGroup />
      </Harness>,
    );
    expect(screen.getByRole('region', { name: '选择内核' })).toBeTruthy();
    const acct = screen.getByRole('region', { name: '账号 │ Codex' });
    expect(within(acct).getByRole('group', { name: '账号来源' })).toBeTruthy();
    for (const id of ['svc', 'apiBase', 'chatgpt', 'chatModel', 'think', 'mtest', 'piApproval', 'maxCost']) expect(row(id), id).toBeNull();
    expect(within(screen.getByRole('region', { name: '模型' })).getByRole('group', { name: '主会话模型' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Pi 运行' })).toBeNull();
    cleanup();

    render(
      <Harness runtime={piRuntime()}>
        <KernelGroup />
      </Harness>,
    );
    const pi = screen.getByRole('region', { name: '账号 │ Pi' });
    expect(within(pi).getByRole('group', { name: '模型提供方' })).toBeTruthy();
    for (const id of ['acct', 'kernelLogin', 'mainModel']) expect(row(id), id).toBeNull();
    expect(within(screen.getByRole('region', { name: '模型' })).getByRole('group', { name: '模型' })).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Pi 运行' })).getByRole('group', { name: '写文件或运行命令前请求批准' })).toBeTruthy();
  });

  it('follows a kernel picked but not applied yet', async () => {
    render(
      <Harness runtime={codex()}>
        <KernelGroup />
      </Harness>,
    );
    await click(screen.getByRole('radio', { name: 'Pi' }).closest('tr')!);
    expect(screen.getByRole('region', { name: '账号 │ Pi' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: '账号 │ Codex' })).toBeNull();
  });
});

describe('settings › 内核 › 选择内核', () => {
  function Apply() {
    const { model } = useSettings();
    return <button onClick={() => void model.applyAll()}>应用</button>;
  }
  const puts = (request: { mock: { calls: unknown[][] } }) => request.mock.calls.filter((c) => c[0] === 'PUT' && c[1] === '/character/runtime').map((c) => c[2]);

  it('picks Codex or Claude Code that the running backend turned away for harness_bridge, and turns the plug-in on with it', async () => {
    // The default: harness_bridge off in config.json and in the running agentd, Pi with no connection.
    const off = (id: 'codex' | 'claude', title: string) => ({ id, title, available: false, reason: 'plugin_off' });
    const wire = {
      ...WIRE_RUNTIME,
      backend: 'pi',
      runtime_source: 'bundled',
      ready: false,
      error: 'pi_connection_missing',
      available_backends: [{ id: 'pi', title: 'Pi', available: true, reason: null }, off('codex', 'Codex'), off('claude', 'Claude Code')],
      installed_runtimes: [],
      selected_runtime: null,
    } as WireRuntimePublic;
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
    for (const [name, backend] of [['Codex', 'codex'], ['Claude Code', 'claude']] as const) {
      render(
        <Harness runtime={runtimeView(wire)}>
          <KernelGroup />
          <Apply />
        </Harness>,
      );
      await click(screen.getByRole('radio', { name }).closest('tr')!);
      expect(save).not.toHaveBeenCalled();
      expect(screen.getByRole('radio', { name }).getAttribute('aria-checked'), name).toBe('true');
      await click(screen.getByRole('button', { name: '应用' }));
      expect(puts(request).at(-1), name).toMatchObject({ backend });
      expect(save).toHaveBeenLastCalledWith({ 'plugins.harness_bridge': true });
      save.mockClear();
      cleanup();
    }

    // Looked at, then put back: the plug-in stays off.
    function Revert() {
      const { model } = useSettings();
      return <button onClick={model.revertAll}>撤销</button>;
    }
    render(
      <Harness runtime={runtimeView(wire)}>
        <KernelGroup />
        <Revert />
      </Harness>,
    );
    await click(screen.getByRole('radio', { name: 'Codex' }).closest('tr')!);
    await click(screen.getByRole('radio', { name: 'Pi' }).closest('tr')!);
    await click(screen.getByRole('radio', { name: 'Claude Code' }).closest('tr')!);
    await click(screen.getByRole('button', { name: '撤销' }));
    expect(save).not.toHaveBeenCalled();
  });

  it('keeps the kernel table and Codex\'s sections when Codex is picked with harness_bridge off', async () => {
    pluginsOn('light_ai');
    const wire = {
      ...WIRE_RUNTIME,
      backend: 'pi',
      available_backends: [{ id: 'pi', title: 'Pi', available: true, reason: null }, { id: 'codex', title: 'Codex', available: false, reason: 'plugin_off' }],
    } as WireRuntimePublic;
    render(
      <Harness runtime={runtimeView(wire)}>
        <KernelGroup />
      </Harness>,
    );
    await click(screen.getByRole('radio', { name: 'Codex' }).closest('tr')!);
    expect(screen.getByRole('radio', { name: 'Codex' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('region', { name: '账号 │ Codex' })).toBeTruthy();
  });

  it('drops a Pi provider and 本机无需密钥 that Codex does not take when switching to it', async () => {
    const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
    // settings.py validate: Codex takes provider '' or 'openai' only, and local_no_auth only on Pi.
    for (const [wire, want] of [
      [piRuntime(), { backend: 'codex', provider: '' }],
      [runtimeView({ ...WIRE_RUNTIME, backend: 'pi', provider: 'compatible', auth_source: 'local_no_auth' } as WireRuntimePublic), { backend: 'codex', provider: '', auth_source: 'existing_login' }],
    ] as const) {
      render(
        <Harness runtime={wire}>
          <KernelGroup />
          <Apply />
        </Harness>,
      );
      await click(screen.getByRole('radio', { name: 'Codex' }).closest('tr')!);
      await click(screen.getByRole('button', { name: '应用' }));
      expect(puts(request).at(-1)).toMatchObject(want);
      cleanup();
    }
  });
});

describe('settings › 内核 › 模型', () => {
  it('lists a signed-in ChatGPT account\'s models without 刷新列表, and keeps the ID field while signed out', async () => {
    const catalogs = vi.fn();
    const request = window.agenticComplex!.agentd.request;
    window.agenticComplex!.agentd.request = ((method: Parameters<typeof request>[0], path: string, body?: unknown) => {
      if (path === '/model/catalog') catalogs();
      return request(method, path, body);
    }) as typeof request;
    const piChatgpt = () => runtimeView({ ...WIRE_RUNTIME, backend: 'pi', provider: '', auth_source: 'existing_login' } as WireRuntimePublic);
    models = { ...models, provider: 'chatgpt', chatgpt: { ...CHATGPT, active: null } };
    const { unmount } = render(
      <Harness runtime={piChatgpt()}>
        <PiSections />
      </Harness>,
    );
    await act(async () => {});
    expect(catalogs).not.toHaveBeenCalled();
    expect(within(row('chatModel') as HTMLElement).getByRole('textbox')).toBeTruthy();
    unmount();
    models = { ...models, chatgpt: CHATGPT };
    render(
      <Harness runtime={piChatgpt()}>
        <PiSections />
      </Harness>,
    );
    expect(await within(row('chatModel') as HTMLElement).findByRole('button', { name: '默认模型' })).toBeTruthy();
    expect(catalogs).toHaveBeenCalledTimes(1);
  });
});

describe('settings › 内核 › API Key', () => {
  const keyPosts = (request: { mock: { calls: unknown[][] } }) => request.mock.calls.filter((c) => c[0] === 'POST' && c[1] === '/model/settings').map((c) => c[2]);
  const key = () => row('apikey') as HTMLElement;

  it('saves a Pi catalog key for the catalog provider it shows, and waits while the provider or the address is a draft', async () => {
    const saved = models;
    models = { ...saved, provider: 'pi_catalog', backends: { ...saved.backends, pi_catalog: { ...saved.backends.pi_catalog, pi_provider: 'openrouter' } } };
    const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
    render(
      <Harness runtime={piRuntime()}>
        <PiSections />
      </Harness>,
    );
    fireEvent.change(key().querySelector('input[aria-label="API Key"]')!, { target: { value: 'or-0123456789' } });
    await click(within(key()).getByRole('button', { name: '保存' }));
    expect(keyPosts(request)).toEqual([{ provider: 'pi_catalog', pi_provider: 'openrouter', api_key: 'or-0123456789' }]);
    cleanup();
    request.mockClear();

    // Groq picked over the saved OpenRouter: the key row is OpenRouter's until 应用.
    render(
      <Harness runtime={piRuntime()} init={{ draft: { piProvider: 'groq' } }}>
        <PiSections />
      </Harness>,
    );
    fireEvent.change(key().querySelector('input[aria-label="API Key"]')!, { target: { value: 'gsk-0123456789' } });
    expect(within(key()).getByRole('button', { name: '保存' }).getAttribute('aria-disabled')).toBe('true');
    await click(within(key()).getByRole('button', { name: '保存' }));
    expect(keyPosts(request)).toEqual([]);
    cleanup();

    // Anthropic's saved key with a new address drafted: 替换 and 移除 wait for 应用.
    models = saved;
    render(
      <Harness runtime={piRuntime()} init={{ draft: { apiBase: 'https://gateway.example' } }}>
        <PiSections />
      </Harness>,
    );
    for (const name of ['替换', '移除']) expect(within(key()).getByRole('button', { name }).getAttribute('aria-disabled'), name).toBe('true');
  });
});

describe('settings › 应用', () => {
  let m: SettingsModel;
  function Grab() {
    m = useSettings().model;
    return null;
  }
  const OFF_CARD = JSON.stringify({ mode: 'off', url: '', ssh_host: '', start_script: '', command: '', cwd: '' });

  it('keeps a draft made while it runs and a row edited since it was sent, and takes a second click as none', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const services = vi.spyOn(window.agenticComplex!.services, 'save').mockImplementation(async () => {
      await gate;
      return { ok: true };
    });
    render(
      <Harness runtime={piRuntime()} init={{ draft: { svc_tts: OFF_CARD, svc_motion: OFF_CARD } }}>
        <Grab />
      </Harness>,
    );
    let applied!: Promise<boolean>;
    await act(async () => void (applied = m.applyAll()));
    expect(m.applying).toBe(true);
    await act(async () => void (await m.applyAll()));
    act(() => m.set('chatModel', 'claude-sonnet-5'));
    act(() => m.setDraft((d) => ({ ...d, svc_motion: JSON.stringify({ ...JSON.parse(OFF_CARD), mode: 'url', url: 'http://10.0.0.5:7860' }) })));
    await act(async () => {
      release();
      await applied;
    });
    expect(services.mock.calls.map((c) => c[0])).toEqual(['tts', 'motion']);
    expect(Object.keys(m.draft).sort()).toEqual(['chatModel', 'svc_motion']);
    expect(m.applying).toBe(false);
  });

  it('drops the runtime drafts agentd took when the model settings write then fails, and keeps those', async () => {
    const request = window.agenticComplex!.agentd.request.bind(window.agenticComplex!.agentd);
    vi.spyOn(window.agenticComplex!.agentd, 'request').mockImplementation((method, path, body) =>
      method === 'POST' && path === '/model/settings' ? Promise.reject(new Error('down')) : request(method, path, body));
    render(
      <Harness runtime={piRuntime()} init={{ draft: { maxCost: 7, chatModel: 'claude-sonnet-5' } }}>
        <Grab />
      </Harness>,
    );
    await act(async () => void (await m.applyAll()));
    expect(m.draft).toEqual({ chatModel: 'claude-sonnet-5' });
  });
});

describe('settings › AI › AI 对话', () => {
  it('writes light_ai alone for Pi and turns harness_bridge on with it for another kernel', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    render(
      <Harness runtime={piRuntime()}>
        <KernelGroup />
      </Harness>,
    );
    const sw = () => screen.getByRole('switch', { name: 'AI 对话' });
    expect(sw().getAttribute('aria-checked')).toBe('true');
    await click(sw());
    expect(save).toHaveBeenLastCalledWith({ 'plugins.light_ai': false });
    await click(sw());
    expect(save).toHaveBeenLastCalledWith({ 'plugins.light_ai': true });
    cleanup();
    save.mockClear();

    // The demo config has harness_bridge off: Codex cannot answer, so the switch reads off.
    render(
      <Harness runtime={codex()}>
        <KernelGroup />
      </Harness>,
    );
    expect(sw().getAttribute('aria-checked')).toBe('false');
    await click(sw());
    expect(save).toHaveBeenLastCalledWith({ 'plugins.harness_bridge': true });
    expect(sw().getAttribute('aria-checked')).toBe('true');
    await click(sw());
    expect(save).toHaveBeenLastCalledWith({ 'plugins.light_ai': false, 'plugins.harness_bridge': false });
  });
});

describe('settings › AI tab and old links', () => {
  const client = () => createQueryClient();
  async function mount(search: string) {
    await pluginsSaved();
    const root = createRootRoute({ component: SettingsPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
    render(
      <QueryClientProvider client={client()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  }

  it('has one 内核 tab, and group=kernel lands on it', async () => {
    await mount('&group=kernel');
    const nav = await screen.findByRole('tablist', { name: '设置分组' });
    expect(within(nav).getAllByRole('tab').map((t) => t.getAttribute('title'))).toEqual(['通用', '行为', '画面', '交流', '能力', '感知', '内核', '服务', '快捷键', '数据', '关于']);
    expect(within(nav).getByRole('tab', { name: /内核/ }).getAttribute('aria-selected')).toBe('true');
    expect(await screen.findByRole('region', { name: '选择内核' })).toBeTruthy();
  });

  it('keeps the row ids: search and 诊断 jumps land in AI or 服务', () => {
    for (const id of ['plugins.light_ai', 'plugins.harness_bridge', 'kernel', 'kcur', 'acct', 'kernelLogin', 'svc', 'apikey', 'chatModel', 'mainModel', 'piApproval']) expect(groupOf(id), id).toBe('kernel');
    for (const id of ['svc_tts', 'svc_motion', 'svc_mocap', 'svc_llm', 'motionToken', 'mocapToken']) expect(groupOf(id), id).toBe('services');
    expect(searchSettings('模型提供方').map((r) => r.id)).toContain('svc');
    // The old name still finds the rows; no row or section is called that any more.
    expect(searchSettings('模型服务').map((r) => r.id)).toEqual(['svc', 'svc_llm']);
    expect(searchSettings('').concat(searchSettings('服务'), searchSettings('模型')).filter((r) => `${r.label}${r.section}`.includes('模型服务'))).toEqual([]);
    expect(searchSettings('轻量 AI').map((r) => r.id)).toContain('plugins.light_ai');
  });
});

describe('applyAll order and refusal', () => {
  beforeEach(() => {
    localStorage.clear();
    pluginsReset();
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    pluginsReset();
    delete window.agenticComplex;
    window.location.hash = '';
  });

  describe('saving the draft', () => {
    it('applyAll saves agentd before native and preserves notApplied warning toast', async () => {
      const bridge = createFakeBridge({ surface: 'main', still: true });
      const order: string[] = [];
      vi.spyOn(bridge.settings, 'save').mockImplementation(async () => {
        order.push('native');
        return { restart: 'none', notApplied: ['uiZoom'] };
      });
      const realReq = bridge.agentd.request.bind(bridge.agentd);
      vi.spyOn(bridge.agentd, 'request').mockImplementation(async (m, p, b) => {
        if (m === 'PUT' && p === '/character/runtime') order.push('agentd');
        return realReq(m, p, b);
      });
      window.agenticComplex = bridge;
      const native = await demoNative(null);
      const runtime = (await realReq('GET', '/character/runtime')).body as never;
      let modelRef!: ReturnType<typeof useSettingsModel>;
      function Grab() {
        modelRef = useSettingsModel({ draft: { uiZoom: '1.1', maxCost: 5 } }, { native, runtime });
        return modelRef.toast ? <output data-testid="toast">{modelRef.toast.message}</output> : null;
      }
      render(<Grab />);
      await act(async () => void (await modelRef.applyAll()));
      expect(order).toEqual(['agentd', 'native']);
      expect(screen.getByTestId('toast').textContent).toContain('重启 Agentic Complex 后生效');
    });

    it('applyAll leaves the plug-in drafted with a kernel unsaved when agentd refuses the kernel', async () => {
      const bridge = createFakeBridge({ surface: 'main', still: true });
      const save = vi.spyOn(bridge.settings, 'save');
      const realReq = bridge.agentd.request.bind(bridge.agentd);
      vi.spyOn(bridge.agentd, 'request').mockImplementation(async (m, p, b) =>
        m === 'PUT' && p === '/character/runtime' ? ({ status: 409, body: { error: 'character_busy' }, error: { code: 'character_busy' } } as never) : realReq(m, p, b));
      window.agenticComplex = bridge;
      const native = await demoNative(null);
      const runtime = (await realReq('GET', '/character/runtime')).body as never;
      let modelRef!: ReturnType<typeof useSettingsModel>;
      function Grab() {
        modelRef = useSettingsModel({ draft: { kernel: 'codex', 'plugins.harness_bridge': true } }, { native, runtime });
        return null;
      }
      render(<Grab />);
      await act(async () => void (await modelRef.applyAll()));
      expect(save).not.toHaveBeenCalled();
      expect(modelRef.draft).toEqual({ kernel: 'codex', 'plugins.harness_bridge': true });
    });
  });
});
