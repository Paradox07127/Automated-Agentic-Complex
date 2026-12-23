import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { RUNTIME_ERROR } from '../../src/domain/runtimeError';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { runtimeView, useSettings, type RuntimeView } from '../../src/pages/settings/ctx';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import { PiSections } from '../../src/pages/settings/groups/Model';
import { useSettingsModel, type ModelInit, type SettingsModel } from '../../src/pages/settings/model';
import type { Native } from '../../src/pages/settings/native';
import type { ModelProvider, WireModelSettings } from '../../src/pages/settings/wire';
import { pluginsOn, pluginsReset } from './plugins';
import { InFeatures, openSteps, SettingsHost } from './settingsHarness';
import { FeatureBoard } from '../../src/pages/features/Board';
import { FeatureList } from '../../src/pages/features/List';

beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

let native: Native;
let models: WireModelSettings;

function Harness({ children, runtime, init }: { children: ReactNode; runtime: RuntimeView; init?: ModelInit }) {
  return <SettingsHost native={native} runtime={runtime} models={models} init={init}>{children}</SettingsHost>;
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

describe('settings › 内核 › 选择内核', () => {
  function Apply() {
    const { model } = useSettings();
    return <button onClick={() => void model.applyAll()}>应用</button>;
  }
  const puts = (request: { mock: { calls: unknown[][] } }) => request.mock.calls.filter((c) => c[0] === 'PUT' && c[1] === '/character/runtime').map((c) => c[2]);

  it('does not call Pi without a connection or ACP without an agent ready in the kernel table', async () => {
    const status = (name: string) => screen.getByRole('radio', { name }).closest('tr')!.lastElementChild!.textContent;
    const wire = { ...WIRE_RUNTIME, backend: 'pi', runtime_source: 'bundled', ready: false, error: 'pi_connection_missing', installed_runtimes: [], selected_runtime: null } as WireRuntimePublic;
    render(
      <Harness runtime={runtimeView(wire)}>
        <KernelGroup />
      </Harness>,
    );
    openSteps();
    expect(status('Pi')).not.toContain('已就绪');
    expect(status('Pi')).toContain(RUNTIME_ERROR.pi_connection_missing!.label);
    const login = screen.getByRole('radio', { name: 'Pi' }).closest('tr')!.querySelectorAll('td')[4]!.textContent;
    expect(login).not.toBe('无需登录');
    expect(login).toBe('未设服务商或密钥');
    cleanup();
    render(
      <Harness runtime={runtimeView({ ...WIRE_RUNTIME, available_backends: [...WIRE_RUNTIME.available_backends, { id: 'acp', title: 'ACP', available: true, reason: null }] } as WireRuntimePublic)} init={{ draft: { kernel: 'acp', acpAgent: null } }}>
        <KernelGroup />
      </Harness>,
    );
    openSteps();
    expect(status('ACP 智能体')).toContain('请先选择 ACP 智能体');
  });

  it('says in the kernel table that Pi, not picked, has no ChatGPT connection, as step ② would once it is applied', async () => {
    models = { ...models, provider: 'chatgpt', chatgpt: { ...models.chatgpt, profiles: models.chatgpt.profiles.map((p) => ({ ...p, connected: false })) } };
    render(
      <Harness runtime={codex()}>
        <KernelGroup />
      </Harness>,
    );
    openSteps();
    await click(screen.getByRole('button', { name: '更换 AI 引擎' }));
    const cells = screen.getByRole('radio', { name: 'Pi' }).closest('tr')!.querySelectorAll('td');
    expect(cells[4]!.textContent).not.toBe('无需登录');
    expect(cells[4]!.textContent).toBe('尚未连接 ChatGPT 账号');
    expect(cells[5]!.textContent).not.toContain('已就绪');
  });

  it("wraps Pi's whole not-ready reason on its card and in the table's status cell rather than cutting it on one line", () => {
    const wire = { ...WIRE_RUNTIME, backend: 'pi', runtime_source: 'bundled', ready: false, error: 'pi_connection_missing', installed_runtimes: [], selected_runtime: null } as WireRuntimePublic;
    render(
      <Harness runtime={runtimeView(wire)}>
        <KernelGroup />
      </Harness>,
    );
    openSteps();
    const reason = RUNTIME_ERROR.pi_connection_missing!.label;
    const card = within(row('kcur') as HTMLElement).getByText((_, el) => el?.getAttribute('data-stub') === 'StatusTag' && el.textContent!.includes(reason));
    const cell = within(screen.getByRole('radio', { name: 'Pi' }).closest('tr')!.lastElementChild as HTMLElement).getByText((_, el) => el?.getAttribute('data-stub') === 'StatusTag');
    for (const tag of [card, cell]) {
      expect(tag.textContent).toContain(reason);
      expect(tag.parentElement!.className).toContain('wrapTag');
    }
  });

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
      openSteps();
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
    openSteps();
    await click(screen.getByRole('radio', { name: 'Codex' }).closest('tr')!);
    await click(screen.getByRole('radio', { name: 'Pi' }).closest('tr')!);
    await click(screen.getByRole('radio', { name: 'Claude Code' }).closest('tr')!);
    await click(screen.getByRole('button', { name: '撤销' }));
    expect(save).not.toHaveBeenCalled();
  });

  it('says how to install Codex or Claude Code that is not on this computer and checks again from there', async () => {
    const missing = (id: 'codex' | 'claude', title: string) => ({ id, title, available: false, reason: 'runtime_missing' });
    const wire = {
      ...WIRE_RUNTIME,
      backend: 'pi',
      runtime_source: 'bundled',
      ready: false,
      error: 'pi_connection_missing',
      available_backends: [{ id: 'pi', title: 'Pi', available: true, reason: null }, missing('codex', 'Codex'), missing('claude', 'Claude Code')],
      installed_runtimes: [],
      selected_runtime: null,
    } as WireRuntimePublic;
    const write = vi.spyOn(window.agenticComplex!.clipboard, 'writeText');
    render(
      <Harness runtime={runtimeView(wire)}>
        <KernelGroup />
      </Harness>,
    );
    openSteps();
    const hint = (cmd: string) => screen.getByText(cmd).closest('[data-install]') as HTMLElement;
    for (const [name, cmd] of [['Codex', 'npm install -g @openai/codex'], ['Claude Code', 'npm install -g @anthropic-ai/claude-code']] as const) {
      expect(hint(cmd).textContent).toContain(`未检测到 ${name}`);
      await click(within(hint(cmd)).getByRole('button', { name: '复制' }));
      expect(write).toHaveBeenLastCalledWith(cmd);
      expect(within(hint(cmd)).getByRole('button', { name: '重新检测' })).toBeTruthy();
    }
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
      openSteps();
      await click(screen.getByRole('button', { name: '更换 AI 引擎' }));
      await click(screen.getByRole('radio', { name: 'Codex' }).closest('tr')!);
      await click(screen.getByRole('button', { name: '应用' }));
      expect(puts(request).at(-1)).toMatchObject(want);
      cleanup();
    }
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

describe('settings › 内核 › a key dropped with its old address', () => {
  const CLEARED = '模型服务地址已更改，原来的 API Key 已清除，请在「API Key」一行重新填写';
  const read = (provider: ModelProvider, key_cleared: boolean | undefined, has_key = false) => {
    models = { ...models, provider, key_cleared, backends: { ...models.backends, [provider]: { ...models.backends[provider], has_key } } };
  };

  for (const provider of ['anthropic', 'compatible'] as const) {
    it(`${provider}: the API Key row says so while GET /model/settings carries key_cleared, not without it or once a key is saved`, () => {
      const text = () => {
        render(<Harness runtime={piRuntime()}><PiSections /></Harness>);
        const said = row('apikey')!.textContent;
        cleanup();
        return said;
      };
      read(provider, true);
      expect(text()).toContain(CLEARED);
      read(provider, undefined);
      expect(text()).not.toContain(CLEARED);
      read(provider, true, true);
      expect(text()).not.toContain(CLEARED);
    });
  }

  it('another provider picked in its place does not say its key was cleared', () => {
    read('anthropic', true);
    models.backends.openai = { ...models.backends.openai, has_key: false };
    render(<Harness runtime={piRuntime()} init={{ draft: { svc: 'openai' } }}><PiSections /></Harness>);
    expect(row('apikey')!.textContent).toContain('尚未保存');
    expect(row('apikey')!.textContent).not.toContain(CLEARED);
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
    act(() => void m.set('chatModel', 'claude-sonnet-5'));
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

  it('says the key saved for the old address was cleared when a new address took it away', async () => {
    render(
      <Harness runtime={piRuntime()} init={{ draft: { apiBase: 'https://gateway.example' } }}>
        <Grab />
      </Harness>,
    );
    await act(async () => void (await m.applyAll()));
    expect(m.toast).toMatchObject({ message: '模型服务地址已更改，原来的 API Key 已清除，请在「API Key」一行重新填写', severity: 'warning' });
  });
});

describe('settings › 功能 › AI 对话', () => {
  it('writes light_ai alone for Pi and turns harness_bridge on with it for another kernel', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    render(
      <InFeatures>
        <Harness runtime={piRuntime()}>
          <FeatureList />
        </Harness>
      </InFeatures>,
    );
    const sw = () => screen.getByRole('switch', { name: 'AI 对话' });
    await screen.findByRole('switch', { name: 'AI 对话' });
    expect(sw().getAttribute('aria-checked')).toBe('true');
    await click(sw());
    expect(save).toHaveBeenLastCalledWith({ 'plugins.light_ai': false });
    await click(sw());
    expect(save).toHaveBeenLastCalledWith({ 'plugins.light_ai': true });
    cleanup();
    save.mockClear();

    // The demo config has harness_bridge off: Codex cannot answer, so its details read off and offer 开启.
    render(
      <InFeatures>
        <SettingsHost native={native} runtime={codex()} models={models} item="plugins.light_ai">
          <FeatureBoard />
        </SettingsHost>
      </InFeatures>,
    );
    const details = await screen.findByRole('complementary', { name: 'AI 对话' });
    await click(within(details).getByRole('button', { name: '开启' }));
    expect(save).toHaveBeenLastCalledWith({ 'plugins.harness_bridge': true });
    await click(await within(details).findByRole('button', { name: '关闭' }));
    expect(save).toHaveBeenLastCalledWith({ 'plugins.light_ai': false, 'plugins.harness_bridge': false });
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

    it('applyAll keeps the refusal of the voice interface on screen, not a success after it', async () => {
      const bridge = createFakeBridge({ surface: 'main', still: true });
      vi.spyOn(bridge.settings, 'save').mockResolvedValue({ error: 'write_failed' } as never);
      vi.spyOn(bridge.services, 'save').mockResolvedValue({ ok: true, ttsTokenCleared: true });
      window.agenticComplex = bridge;
      const native = await demoNative(null);
      const card = JSON.stringify({ mode: 'url', url: 'http://127.0.0.1:9880', ssh_host: '', start_script: '', command: '', cwd: '' });
      let modelRef!: ReturnType<typeof useSettingsModel>;
      function Grab() {
        modelRef = useSettingsModel({ draft: { svc_tts_api: card, voiceProvider: 'gsv_api' } }, { native });
        return null;
      }
      render(<Grab />);
      await act(async () => void (await modelRef.applyAll()));
      expect(modelRef.toast).toMatchObject({ severity: 'danger' });
      // The token-cleared warning of the record saved first stays with the refusal.
      expect(modelRef.toast!.message).toContain('原有令牌已清除');
      expect(modelRef.toast!.message).toContain('未能保存「语音接口」');
      expect(modelRef.draft).toEqual({ voiceProvider: 'gsv_api' });
    });

    /** The runtime write waits for `release`, then answers 400 when `refuse`; every other request answers at once. */
    async function heldRuntime(refuse = false) {
      const bridge = createFakeBridge({ surface: 'main', still: true });
      const realReq = bridge.agentd.request.bind(bridge.agentd);
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      vi.spyOn(bridge.agentd, 'request').mockImplementation(async (m, p, b) => {
        if (m !== 'PUT' || p !== '/character/runtime') return realReq(m, p, b);
        await gate;
        return refuse ? ({ status: 400, body: { error: 'invalid_runtime_settings' }, error: { code: 'invalid_runtime_settings' } } as never) : realReq(m, p, b);
      });
      window.agenticComplex = bridge;
      const native = await demoNative(null);
      const runtime = (await realReq('GET', '/character/runtime')).body as WireRuntimePublic;
      return { native, runtime, release };
    }

    it('applyAll keeps a file picked again under the same name while the first one is being sent', async () => {
      const { native, runtime, release } = await heldRuntime();
      let modelRef!: ReturnType<typeof useSettingsModel>;
      function Grab() {
        modelRef = useSettingsModel({}, { native, runtime });
        return null;
      }
      render(<Grab />);
      act(() => modelRef.setHandle('exe', { handle: 'a', displayName: 'codex' }));
      let applied!: Promise<boolean>;
      await act(async () => void (applied = modelRef.applyAll()));
      act(() => modelRef.setHandle('exe', { handle: 'b', displayName: 'codex' }));
      await act(async () => {
        release();
        await applied;
      });
      expect(modelRef.draft).toEqual({ exe: 'codex' });
    });

    it('applyAll keeps a row set back to its saved value while the new one is being sent', async () => {
      const { native, runtime, release } = await heldRuntime();
      let modelRef!: ReturnType<typeof useSettingsModel>;
      function Grab() {
        modelRef = useSettingsModel({}, { native, runtime });
        return null;
      }
      render(<Grab />);
      const saved = modelRef.vals.maxCost;
      act(() => void modelRef.set('maxCost', 7));
      let applied!: Promise<boolean>;
      await act(async () => void (applied = modelRef.applyAll()));
      act(() => void modelRef.set('maxCost', saved!));
      await act(async () => {
        release();
        await applied;
      });
      expect(modelRef.draft).toEqual({ maxCost: saved });
      expect(modelRef.value('maxCost')).toBe(saved);
    });

    it('applyAll keeps a row set back to the value being sent when that save fails', async () => {
      const { native, runtime, release } = await heldRuntime(true);
      let modelRef!: ReturnType<typeof useSettingsModel>;
      function Grab() {
        modelRef = useSettingsModel({}, { native, runtime });
        return null;
      }
      render(<Grab />);
      act(() => void modelRef.set('maxCost', 7));
      let applied!: Promise<boolean>;
      await act(async () => void (applied = modelRef.applyAll()));
      act(() => void modelRef.set('maxCost', 8));
      act(() => void modelRef.set('maxCost', 7));
      await act(async () => {
        release();
        await applied;
      });
      expect(modelRef.draft).toEqual({ maxCost: 7 });
      expect(modelRef.value('maxCost')).toBe(7);
    });
  });
});
