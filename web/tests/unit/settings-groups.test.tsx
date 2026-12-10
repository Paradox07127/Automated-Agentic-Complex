import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { Capabilities } from '../../src/bridge/protocol';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { PERMISSIONS, WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative, routes } from '../../src/mock/settings';
import { runtimeView, SettingsCtx, useSettings, type RuntimeView, type SettingsCtxValue } from '../../src/pages/settings/ctx';
import { diagView } from '../../src/pages/settings/diag';
import type { Native } from '../../src/pages/settings/native';
import { AboutGroup } from '../../src/pages/settings/groups/About';
import { GeneralGroup } from '../../src/pages/settings/groups/General';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import { KeysGroup } from '../../src/pages/settings/groups/Keys';
import { ActGroup } from '../../src/pages/settings/groups/Act';
import { SeeGroup } from '../../src/pages/settings/groups/See';
import { SpeakGroup } from '../../src/pages/settings/groups/Speak';
import { useSettingsModel } from '../../src/pages/settings/model';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { createQueryClient } from '../../src/data/queryClient';
import { SettingsPage } from '../../src/pages/settings/Page';
import { searchSettings } from '../../src/pages/settings/registry';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { CharGroup } from '../../src/pages/settings/groups/Character';
import { DataGroup } from '../../src/pages/settings/groups/Data';
import { setDevMode } from '../../src/shell/devMode';
import { MotionTokenRow } from '../../src/pages/settings/groups/ServiceSecrets';

// Every plug-in on, so each group shows all its rows.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

function install(caps: Partial<Capabilities> = {}) {
  const bridge = createFakeBridge({ surface: 'main', still: true, capabilities: caps });
  window.agenticComplex = bridge;
  return bridge;
}

async function loggedOutRuntime(): Promise<RuntimeView> {
  const r = routes.find((x) => x.method === 'GET' && x.path === '/character/runtime');
  const res = await r!.handler({ method: 'GET', path: '/character/runtime', params: {}, query: new URLSearchParams('demo=logged-out'), body: null });
  return runtimeView(res.body as WireRuntimePublic);
}

let native: Native;
const DIAG = diagView(null);

/** The signed-out kernel's login command, set to a short one or to none (agentd sends null for a bundled runtime). */
const withLogin = (r: RuntimeView, cmd: string | null = 'codex login'): RuntimeView => ({ ...r, runtimes: r.runtimes.map((x) => (x.id === r.selected ? { ...x, login_command: cmd } : x)) });

function Harness({ children, runtime = null }: { children: ReactNode; runtime?: RuntimeView | null }) {
  const model = useSettingsModel({}, { native, runtime: runtime?.wire ?? null });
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
    models: null,
    diag: DIAG,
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
      {model.confirm && (
        <div role="dialog" aria-label={model.confirm.title}>
          <button onClick={() => void model.confirm?.onConfirm()}>{model.confirm.confirmLabel}</button>
        </div>
      )}
      {model.toast && <output data-testid="toast">{model.toast.message}</output>}
    </SettingsCtx.Provider>
  );
}

beforeEach(async () => {
  install();
  native = await demoNative(null);
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

describe('settings › 隐私', () => {
  it('renders coding-session consent off by default and saves its native setting, asking before deletion when switched off', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const consent = vi.spyOn(window.agenticComplex!.settings, 'confirmDestructive');
    render(
      <Harness>
        <SeeGroup />
      </Harness>,
    );
    const toggle = screen.getByRole('switch', { name: '允许读取智能体会话' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(native.rows.agent_sessions).toMatchObject({ default: false, restart: 'none', destructive: true });
    await act(async () => fireEvent.click(toggle));
    expect(save).toHaveBeenCalledWith({ agent_sessions: true });
    save.mockClear();
    await act(async () => fireEvent.click(toggle));
    expect(screen.getByRole('dialog', { name: '关闭「允许读取智能体会话」并删除已收集的内容？' })).toBeTruthy();
    expect(save).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '关闭并删除' })));
    expect(consent).toHaveBeenCalledWith('agent_sessions');
    expect(save).toHaveBeenCalledWith({ agent_sessions: false });
    expect((await window.agenticComplex!.settings.read()).saved.agent_sessions).toBe(false);
  });

  it('asks before switching off「窗口文字」and deleting what it collected', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    render(
      <Harness>
        <SeeGroup />
      </Harness>,
    );
    await act(async () => fireEvent.click(screen.getByRole('switch', { name: '允许读取窗口文本' })));
    expect(screen.getByRole('dialog', { name: '关闭「允许读取窗口文本」并删除已收集的内容？' }).textContent).toBe('关闭并删除');
    expect(save).not.toHaveBeenCalled();
  });

  it('writes a non-deleting switch at once', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    render(
      <Harness>
        <SeeGroup />
      </Harness>,
    );
    await act(async () => fireEvent.click(screen.getByRole('switch', { name: '记录键鼠交互频次' })));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(save).toHaveBeenCalledWith({ keys: false });
  });
});

describe('settings › 交流 › 语音', () => {
  /** A bridge whose agentd answers `voice_slow` with `slow`, and 语音 saved off. */
  function machine(slow: boolean | null) {
    const bridge = createFakeBridge({ surface: 'main', still: true,
      routes: [{ method: 'GET', path: '/capabilities', handler: () => ({ status: 200, body: { voice_slow: slow } }) }] });
    window.agenticComplex = bridge;
    native = { ...native, saved: { ...native.saved, 'plugins.voice': false } };
    render(
      <Harness>
        <SpeakGroup />
      </Harness>,
    );
    return { request: vi.spyOn(bridge.agentd, 'request'), save: vi.spyOn(bridge.settings, 'save') };
  }

  it('on a slow machine says voice will be slow and turns it on only once confirmed', async () => {
    const { request, save } = machine(true);
    await act(async () => fireEvent.click(screen.getByRole('switch', { name: '语音' })));
    const dialog = await screen.findByRole('dialog', { name: '仍要打开语音？' });
    expect(request).toHaveBeenCalledWith('GET', '/capabilities?voice_speed=1');
    expect(save).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: '仍然打开' })));
    expect(save).toHaveBeenCalledWith({ 'plugins.voice': true });
  });

  it('turns it on at once where voice is not slow or agentd cannot tell', async () => {
    for (const slow of [false, null]) {
      const { save } = machine(slow);
      await act(async () => fireEvent.click(screen.getByRole('switch', { name: '语音' })));
      await waitFor(() => expect(save).toHaveBeenCalledWith({ 'plugins.voice': true }));
      expect(screen.queryByRole('dialog')).toBeNull();
      cleanup();
    }
  });
});

describe('settings › 通用 › 通知方式', () => {
  it('routes 提醒 like 完成: 出声 / 只出卡 / 不提示, saved under n_remind', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    render(
      <Harness>
        <SpeakGroup />
        <GeneralGroup />
      </Harness>,
    );
    const row = screen.getByRole('radiogroup', { name: '提醒' });
    const companion = screen.getByRole('radiogroup', { name: '主动交互' }).closest('[data-row="speakWhen"]');
    expect(companion?.textContent).toContain('任务结果与已设提醒仍正常送达');
    expect(within(row).getAllByRole('radio').map((r) => r.getAttribute('aria-label'))).toEqual(['提醒：卡片并提示音', '提醒：仅显示卡片', '提醒：不提示']);
    await act(async () => fireEvent.click(within(row).getByRole('radio', { name: '提醒：仅显示卡片' })));
    expect(save).toHaveBeenCalledWith({ n_remind: 'card' });
  });
});

describe('settings › 快捷键', () => {
  it('lists 读取选中文字 at ⌃⌥S, checks a new combo, and 清除 saves "" under hk_sel', async () => {
    vi.spyOn(window.agenticComplex!.settings, 'recordHotkey').mockResolvedValue('⌃⌥J');
    const check = vi.spyOn(window.agenticComplex!.settings, 'validateHotkey');
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const { container } = render(
      <Harness>
        <KeysGroup />
      </Harness>,
    );
    const row = container.querySelector('[data-row="hk_sel"]') as HTMLElement;
    expect(row.textContent).toContain('读取当前选中文本');
    expect(row.textContent).toContain('⌃⌥S');
    await act(async () => fireEvent.click(within(row).getByRole('button', { name: '更改' })));
    expect(check).toHaveBeenCalledWith('hk_sel', '⌃⌥J');
    expect(save).toHaveBeenLastCalledWith({ hk_sel: '⌃⌥J' });
    await act(async () => fireEvent.click(within(row).getByRole('button', { name: '清除' })));
    expect(save).toHaveBeenLastCalledWith({ hk_sel: '' });
  });
});

describe('settings › 能做 › 系统权限', () => {
  // The section is one summary line and a fold of a row per permission, open by itself while one is missing.
  const unfold = async () => expect(screen.getByRole('button', { name: /^各项权限/ }).getAttribute('aria-expanded')).toBe('true');

  it('opens system settings through the bridge and offers a re-check', async () => {
    const request = vi.spyOn(window.agenticComplex!.permissions, 'openSettings');
    render(
      <Harness>
        <ActGroup />
      </Harness>,
    );
    await unfold();
    const open = screen.getByRole('button', { name: '打开系统设置' });
    await act(async () => fireEvent.click(open));
    expect(request).toHaveBeenCalledWith('automation');
    expect(screen.getByTestId('toast').textContent).toContain('自动化');
    expect(screen.getByRole('button', { name: '重新检测' })).toBeTruthy();
  });

  it('disables「去系统设置」when the shell cannot open system settings', async () => {
    install({ systemSettings: false });
    render(
      <Harness>
        <ActGroup />
      </Harness>,
    );
    await unfold();
    expect(screen.getByRole('button', { name: '打开系统设置' }).getAttribute('aria-disabled')).toBe('true');
  });
});

describe('settings › 启动与关于', () => {
  it('gives 登录时启动 the switch only under 通用, also when the shell reports the login item did not take', () => {
    native = { ...native, statuses: { ...native.statuses, login: '系统没有允许登录项' } };
    const { container } = render(
      <Harness>
        <GeneralGroup />
      </Harness>,
    );
    const row = container.querySelector('[data-row="login"]') as HTMLElement;
    expect(within(row).getByRole('switch', { name: '登录后自动启动' })).toBeTruthy();
    expect(within(row).queryByRole('button', { name: '去系统设置' })).toBeNull();
  });

  it('gives 自动检查更新 its switch and 立即检查 under the version plate, and warns when the app cannot check', async () => {
    const action = vi.spyOn(window.agenticComplex!.app, 'action');
    const { container } = render(
      <Harness>
        <AboutGroup />
      </Harness>,
    );
    const row = container.querySelector('[data-row="update"]') as HTMLElement;
    expect(within(row).getByRole('switch', { name: '自动检查更新' }).getAttribute('aria-checked')).toBe('true');
    await act(async () => fireEvent.click(within(row).getByRole('button', { name: '立即检查' })));
    expect(action).toHaveBeenCalledWith('check_updates');
    expect(screen.queryByTestId('toast')).toBeNull();
    action.mockRejectedValueOnce(new Error('not_implemented'));
    await act(async () => fireEvent.click(within(row).getByRole('button', { name: '立即检查' })));
    expect(screen.getByTestId('toast').textContent).toBe('只有安装的 app 能检查更新');
  });

  it('shows 更新渠道 indented right under 自动检查更新 only while that is on, and saves the channel picked', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const { container } = render(
      <Harness>
        <AboutGroup />
      </Harness>,
    );
    const ids = () => [...container.querySelectorAll<HTMLElement>('[data-row]')].map((e) => e.dataset.row);
    expect(ids().indexOf('updateChannel')).toBe(ids().indexOf('update') + 1);
    const row = container.querySelector('[data-row="updateChannel"]') as HTMLElement;
    expect(row.dataset.sub).toBe('true');
    expect(within(row).getByText('更新渠道')).toBeTruthy();
    expect(within(row).getByRole('radio', { name: '稳定版' }).getAttribute('aria-checked')).toBe('true');
    await act(async () => fireEvent.click(within(row).getByRole('radio', { name: '开发版' })));
    expect(save).toHaveBeenCalledWith({ updateChannel: 'beta' });
    const update = container.querySelector('[data-row="update"]') as HTMLElement;
    await act(async () => fireEvent.click(within(update).getByRole('switch', { name: '自动检查更新' })));
    expect(container.querySelector('[data-row="updateChannel"]')).toBeNull();
  });

  it('asks before 重新运行首次设置 opens the setup window', async () => {
    const action = vi.spyOn(window.agenticComplex!.app, 'action');
    const { container } = render(
      <Harness>
        <AboutGroup />
      </Harness>,
    );
    await act(async () => fireEvent.click(within(container.querySelector('[data-row="onb"]') as HTMLElement).getByRole('button', { name: '开始' })));
    expect(action).not.toHaveBeenCalledWith('open_onboarding');
    const dialog = screen.getByRole('dialog', { name: '重新运行首次设置？' });
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: '开始' })));
    expect(action).toHaveBeenCalledWith('open_onboarding');
  });
});

describe('settings › 角色内核', () => {
  it('offers the app sign-in for Codex and Claude Code only, and shows the signed-in account with sign-out', async () => {
    const { acctOptions } = await import('../../src/pages/settings/fields');
    expect(acctOptions('codex').map((o) => [o.value, o.disabled ?? false])).toEqual([['existing_login', false], ['api_key', false], ['product_login', false]]);
    expect(acctOptions('claude').map((o) => o.value)).toEqual(['existing_login', 'product_login']);
    const signedIn = { pending: null, error: null, detail: null, accounts: { claude: { signed_in: true, email: 'me@example.com', plan: 'max' } } };
    const claude = (extra: Partial<WireRuntimePublic>) =>
      runtimeView({ ...WIRE_RUNTIME, backend: 'claude', auth_source: 'product_login', provider: '', ready: true,
        available_backends: [...WIRE_RUNTIME.available_backends, { id: 'claude', title: 'Claude Code', available: true, reason: null }], ...extra });
    const { unmount } = render(
      <Harness runtime={claude({ product_login: signedIn })}>
        <KernelGroup />
      </Harness>,
    );
    const row = () => document.querySelector('[data-row="kernelLogin"]') as HTMLElement;
    expect(within(row()).getByText('me@example.com │ max')).toBeTruthy();
    expect(within(row()).getByRole('button', { name: '重新登录' })).toBeTruthy();
    expect(within(row()).getByRole('button', { name: '登出' })).toBeTruthy();
    unmount();
    render(
      <Harness runtime={claude({ product_login: { ...signedIn, pending: { backend: 'claude', acp_agent: null } } })}>
        <KernelGroup />
      </Harness>,
    );
    expect(within(row()).getByText('请在浏览器中完成登录后返回')).toBeTruthy();
    expect(within(row()).getByRole('button', { name: '取消登录' })).toBeTruthy();
    cleanup();
    render(
      <Harness runtime={claude({ product_login: { ...signedIn, error: 'login_denied', detail: 'Use the other client' } })}>
        <KernelGroup />
      </Harness>,
    );
    expect(within(row()).getByText(/：Use the other client$/)).toBeTruthy();
    cleanup();
    render(
      <Harness runtime={claude({ auth_source: 'existing_login' })}>
        <KernelGroup />
      </Harness>,
    );
    expect(row()).toBeNull();
  });

  it('shows no login command when agentd names none', async () => {
    render(
      <Harness runtime={withLogin(await loggedOutRuntime(), null)}>
        <KernelGroup />
      </Harness>,
    );
    expect(screen.queryByRole('button', { name: '在终端运行' })).toBeNull();
    expect(screen.queryByText('codex login')).toBeNull();
  });

  it('runs the login command in a terminal when the shell can', async () => {
    const run = vi.spyOn(window.agenticComplex!.open, 'runInTerminal');
    const runtime = withLogin(await loggedOutRuntime());
    render(
      <Harness runtime={runtime}>
        <KernelGroup />
      </Harness>,
    );
    await act(async () => fireEvent.click(screen.getAllByRole('button', { name: '在终端运行' })[0]!));
    expect(run).toHaveBeenCalledWith('codex login');
  });

  it('shows the login command with copy and run-in-terminal, and falls back to copying', async () => {
    install({ runInTerminal: false });
    const write = vi.spyOn(window.agenticComplex!.clipboard, 'writeText');
    const runtime = withLogin(await loggedOutRuntime());
    render(
      <Harness runtime={runtime}>
        <KernelGroup />
      </Harness>,
    );
    expect(screen.getAllByText('codex login').length).toBeGreaterThan(0);
    await act(async () => fireEvent.click(screen.getAllByRole('button', { name: '在终端运行' })[0]!));
    expect(write).toHaveBeenCalledWith('codex login');
    expect(screen.getAllByRole('button', { name: '改用 Pi' }).length).toBeGreaterThan(0);
  });

  it('leaves the executable to auto-detect for a newly picked kernel and keeps the saved one for its own', async () => {
    const codex = WIRE_RUNTIME.selected_runtime!;
    const claude = { ...codex, backend: 'claude' as const, path: '/opt/homebrew/bin/claude', login_command: null };
    const runtime = runtimeView({
      ...WIRE_RUNTIME,
      executable: '/opt/homebrew/bin/codex',
      available_backends: [...WIRE_RUNTIME.available_backends, { id: 'claude', title: 'Claude Code', available: true, reason: null }],
      installed_runtimes: [codex, claude],
    });
    vi.spyOn(window.agenticComplex!.files, 'pickFile').mockResolvedValue({ handle: 'h1', displayName: '/usr/local/bin/codex' });
    function Draft() {
      return <output data-testid="draft">{JSON.stringify(useSettings().model.draft)}</output>;
    }
    render(
      <Harness runtime={runtime}>
        <KernelGroup />
        <Draft />
      </Harness>,
    );
    const exe = () => screen.getByText('可执行文件').closest('[data-row]')!.querySelector('code')!.textContent;
    const draft = () => JSON.parse(screen.getByTestId('draft').textContent ?? '{}') as Record<string, unknown>;
    const row = (name: string) => screen.getByRole('radio', { name }).closest('tr')!;
    expect(exe()).toBe('/opt/homebrew/bin/codex');
    // 工作区 has its own 选择… under the band too.
    await act(async () => fireEvent.click(within(screen.getByText('可执行文件').closest('[data-row]') as HTMLElement).getByRole('button', { name: '选择…' })));
    expect(draft()).toEqual({ exe: '/usr/local/bin/codex' });
    await act(async () => fireEvent.click(row('Claude Code')));
    expect(draft()).toEqual({ kernel: 'claude' });
    expect(exe()).toBe('自动检测');
    await act(async () => fireEvent.click(row('Codex')));
    expect(draft()).toEqual({});
    expect(exe()).toBe('/opt/homebrew/bin/codex');
  });
});

describe('settings › 角色内核 › ACP', () => {
  const AGENTS = {
    agents: [
      { id: 'gemini', name: 'Gemini CLI', version: '0.9.0', source: 'npx', command: ['npx', '@google/gemini-cli'], probe: null, native_backend: null },
      { id: 'claude-acp', name: 'Claude Agent', version: '0.5.0', source: 'local', command: ['/usr/local/bin/claude-agent-acp'],
        probe: { ok: true, agent_info: { name: 'claude-agent-acp', version: '0.5.0' }, auth_methods: [], error: null }, native_backend: 'claude' },
      { id: 'fast-agent', name: 'fast-agent', version: '0.3.0', source: 'uvx', command: ['uvx', 'fast-agent-acp'], probe: null, native_backend: null },
      { id: 'goose', name: 'Goose', version: null, source: 'local', command: ['/usr/local/bin/goose', 'acp'],
        probe: { ok: false, agent_info: null, auth_methods: [{ id: 'oauth', name: 'Sign in with Block' }, { id: 'key', name: 'API Key', _meta: { 'api-key': { provider: 'block' } } }], error: 'auth_required' }, native_backend: null },
    ],
    npx: false,
    uvx: true,
  };
  let refresh: Array<string | null> = [];
  const acp = (extra: Partial<WireRuntimePublic> = {}) =>
    runtimeView({
      ...WIRE_RUNTIME,
      backend: 'acp',
      acp_agent: null,
      acp_launcher: 'local',
      ready: true,
      selected_runtime: null,
      available_backends: [...WIRE_RUNTIME.available_backends, { id: 'acp', title: 'ACP', available: true, reason: null }],
      ...extra,
    });
  function Draft() {
    return <output data-testid="draft">{JSON.stringify(useSettings().model.draft)}</output>;
  }
  const draft = () => JSON.parse(screen.getByTestId('draft').textContent ?? '{}') as Record<string, unknown>;

  beforeEach(() => {
    refresh = [];
    window.agenticComplex = createFakeBridge({
      surface: 'main',
      still: true,
      routes: [{ method: 'GET', path: '/character/acp/agents', handler: ({ query }) => (refresh.push(query.get('refresh')), { status: 200, body: AGENTS }) }],
    });
  });

  it('lists local agents first, keeps npx rows unpickable without npx, and drafts the picked agent and launcher', async () => {
    render(
      <Harness runtime={acp()}>
        <KernelGroup />
        <Draft />
      </Harness>,
    );
    const grid = await screen.findByRole('grid', { name: 'ACP 智能体' });
    const rows = within(grid).getAllByRole('row').slice(1);
    const names = (rs: HTMLElement[]) => rs.map((r) => r.querySelector('td:nth-child(2)')?.textContent);
    expect(names(rows)).toEqual(['Claude Agent', 'Goose']);
    expect(rows[1]!.textContent).toContain('Sign in with Block');
    expect(screen.queryByRole('grid', { name: '更多（需下载）' })).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '更多（需下载）' })));
    const more = within(screen.getByRole('grid', { name: '更多（需下载）' })).getAllByRole('row').slice(1);
    expect(names(more)).toEqual(['Gemini CLI', 'fast-agent']);
    expect(within(more[0]!).getByRole('button', { name: '下载并运行' }).getAttribute('aria-disabled')).toBe('true');
    await act(async () => fireEvent.click(more[0]!));
    expect(draft()).toEqual({});
    await act(async () => fireEvent.click(within(more[1]!).getByRole('button', { name: '下载并运行' })));
    expect(draft()).toEqual({ acpAgent: 'fast-agent', acpLauncher: 'uvx' });
    await act(async () => fireEvent.click(rows[1]!));
    expect(draft()).toEqual({ acpAgent: 'goose' });
    expect(screen.queryByRole('radiogroup', { name: 'ACP 权限' })).toBeNull();
    for (const row of ['账号来源', '服务提供方', '运行来源', '可执行文件']) expect(screen.queryByText(row)).toBeNull();
    const kernelRow = screen.getByRole('radio', { name: 'ACP' }).closest('tr')!;
    expect(kernelRow.textContent).toContain('已就绪');
  });

  it('offers the native kernel instead of the Claude bridge, and installs an npx agent', async () => {
    const installs: unknown[] = [];
    window.agenticComplex = createFakeBridge({
      surface: 'main',
      still: true,
      routes: [
        { method: 'GET', path: '/character/acp/agents', handler: () => ({ status: 200, body: AGENTS }) },
        {
          method: 'POST',
          path: '/character/acp/install',
          handler: ({ body }) => (installs.push(body), { status: 200, body: { ok: true, agent_id: 'gemini', command: ['/opt/homebrew/bin/npm', 'install', '-g', '@google/gemini-cli@0.9.0'], exit: 0, output_tail: 'added 1 package' } }),
        },
      ],
    });
    const request = vi.spyOn(window.agenticComplex.agentd, 'request');
    const backends: WireRuntimePublic['available_backends'] = [
      ...WIRE_RUNTIME.available_backends,
      { id: 'acp', title: 'ACP', available: true, reason: null },
      { id: 'claude', title: 'Claude Code', available: true, reason: null },
    ];
    render(
      <Harness runtime={acp({ available_backends: backends })}>
        <KernelGroup />
        <Draft />
      </Harness>,
    );
    const grid = await screen.findByRole('grid', { name: 'ACP 智能体' });
    const [claude] = within(grid).getAllByRole('row').slice(1);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '更多（需下载）' })));
    const [gemini, fast] = within(screen.getByRole('grid', { name: '更多（需下载）' })).getAllByRole('row').slice(1);
    expect(within(claude!).getByText('直连模式')).toBeTruthy();
    expect(within(claude!).getByRole('radio').getAttribute('aria-disabled')).toBe('true');
    await act(async () => fireEvent.click(claude!));
    expect(draft()).toEqual({});
    expect(within(fast!).getByRole('button', { name: '安装' })).toBeTruthy();
    await act(async () => fireEvent.click(within(gemini!).getByRole('button', { name: '安装' })));
    expect(installs).toEqual([{ agent_id: 'gemini' }]);
    expect(screen.getByTestId('toast').textContent).toBe('已安装 Gemini CLI');
    expect(draft()).toEqual({});
    await act(async () => fireEvent.click(within(claude!).getByRole('button', { name: '改用 Claude Code' })));
    expect(request).toHaveBeenCalledWith('PUT', '/character/runtime', expect.objectContaining({ backend: 'claude' }));
  });

  it('keeps a saved Claude bridge pickable and names a failed install', async () => {
    window.agenticComplex = createFakeBridge({
      surface: 'main',
      still: true,
      routes: [
        { method: 'GET', path: '/character/acp/agents', handler: () => ({ status: 200, body: AGENTS }) },
        { method: 'POST', path: '/character/acp/install', handler: () => ({ status: 400, body: { error: 'acp_installer_missing' } }) },
      ],
    });
    render(
      <Harness runtime={acp({ acp_agent: 'claude-acp' })}>
        <KernelGroup />
      </Harness>,
    );
    const grid = await screen.findByRole('grid', { name: 'ACP 智能体' });
    const [claude] = within(grid).getAllByRole('row').slice(1);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '更多（需下载）' })));
    const [gemini] = within(screen.getByRole('grid', { name: '更多（需下载）' })).getAllByRole('row').slice(1);
    expect(within(claude!).getByRole('radio').getAttribute('aria-checked')).toBe('true');
    expect(within(claude!).getByRole('radio').getAttribute('aria-disabled')).toBeNull();
    expect(within(claude!).getByText('直连模式')).toBeTruthy();
    await act(async () => fireEvent.click(within(gemini!).getByRole('button', { name: '安装' })));
    expect(screen.getByTestId('toast').textContent).toBe('安装 Gemini CLI 失败：本机没有 npm 或 uv');
  });

  it('re-checks the local agents with refresh=1', async () => {
    render(
      <Harness runtime={acp()}>
        <KernelGroup />
      </Harness>,
    );
    await screen.findAllByText('Claude Agent');
    await act(async () => fireEvent.click(within(screen.getByRole('region', { name: 'ACP 智能体' })).getByRole('button', { name: '重新检测' })));
    expect(refresh).toEqual([null, '1']);
  });

  it('signs a signed-out ACP agent in from the app with its own method, without a terminal', async () => {
    const started: unknown[] = [];
    window.agenticComplex = createFakeBridge({
      surface: 'main',
      still: true,
      routes: [
        { method: 'GET', path: '/character/acp/agents', handler: () => ({ status: 200, body: AGENTS }) },
        { method: 'POST', path: '/character/login/start', handler: ({ body }) => (started.push(body), { status: 200, body: { pending: { backend: 'acp', acp_agent: 'goose' }, error: null, detail: null, accounts: {} } }) },
      ],
    });
    render(
      <Harness runtime={acp({ acp_agent: 'goose', ready: false, error: 'acp_auth_required' })}>
        <KernelGroup />
      </Harness>,
    );
    await screen.findByText('Goose');
    expect(screen.queryByRole('button', { name: '在终端运行' })).toBeNull();
    expect(screen.getByRole('button', { name: '前往登录' })).toBeTruthy();
    const row = document.querySelector('[data-row="kernelLogin"]') as HTMLElement;
    await act(async () => fireEvent.click(within(row).getByRole('button', { name: '登录' })));
    expect(started).toEqual([{ method_id: 'oauth' }]);
    expect(within(row).getByRole('button', { name: '登出' })).toBeTruthy();
  });

  it('signs DeepSeek Harness in through the DeepSeek desktop client, or runs it on the saved DeepSeek key', async () => {
    const started: unknown[] = [];
    window.agenticComplex = createFakeBridge({
      surface: 'main',
      still: true,
      routes: [
        { method: 'GET', path: '/character/acp/agents', handler: () => ({ status: 200, body: AGENTS }) },
        { method: 'POST', path: '/character/login/start', handler: ({ body }) => (started.push(body), { status: 200, body: { pending: { backend: 'deepseek', acp_agent: null }, error: null, detail: null, accounts: {} } }) },
      ],
    });
    const view = render(
      <Harness runtime={acp({ acp_agent: 'deepseek-harness', auth_source: 'existing_login', ready: false, error: 'product_login_required' })}>
        <KernelGroup />
      </Harness>,
    );
    await screen.findByText('使用 DeepSeek 客户端中的已登录账号', { exact: false });
    expect(document.querySelector('[data-row="acct"]')!.textContent).toContain('DeepSeek 账号');
    const row = document.querySelector('[data-row="kernelLogin"]') as HTMLElement;
    await act(async () => fireEvent.click(within(row).getByRole('button', { name: '登录' })));
    expect(started).toEqual([{}]);
    // The desktop client owns the account's sign-out.
    expect(within(row).queryByRole('button', { name: '登出' })).toBeNull();
    view.unmount();
    render(
      <Harness runtime={acp({ acp_agent: 'deepseek-harness', auth_source: 'api_key' })}>
        <KernelGroup />
      </Harness>,
    );
    await screen.findByText('DeepSeek API Key', { exact: false });
    expect(document.querySelector('[data-row="acct"]')!.textContent).toContain('使用 API 凭据');
    expect(document.querySelector('[data-row="kernelLogin"]')).toBeNull();
  });
});

describe('rows for 简报时间 and 代理', () => {
  beforeEach(() => {
    pluginsOn();
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  });
  afterEach(() => {
    cleanup();
    pluginsReset();
    delete window.agenticComplex;
    window.location.hash = '';
  });

  async function mount(search: string) {
    await pluginsSaved();
    const router = createRouter({ routeTree: createRootRoute({ component: SettingsPage }), history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  }

  const row = (id: string) => document.querySelector(`[data-row="${id}"]`) as HTMLElement;
  const click = (el: Element) => act(async () => void fireEvent.click(el));
  const tip = (id: string) => row(id).querySelector('[role="tooltip"]')?.textContent ?? '';

  describe('感知 › 每日简报 › 简报时间', () => {
    it('picks the time agentd writes the briefs after, to the minute, through POST /observation/briefs/settings', async () => {
      const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
      await mount('&group=privacy');
      const hour = await screen.findByRole('group', { name: '简报生成时间' });
      const selectHour = await within(hour).findByRole('button', { name: '选择简报生成时间' });
      expect(hour.textContent).toContain('09:00');
      await click(selectHour);
      const list = screen.getByRole('listbox', { name: '简报生成时间 时' });
      expect(within(list).getAllByRole('option')).toHaveLength(24);
      await click(within(list).getByRole('option', { name: '08' }));
      await click(within(screen.getByRole('listbox', { name: '简报生成时间 分' })).getByRole('option', { name: '45' }));
      await waitFor(() => expect(request).toHaveBeenCalledWith('POST', '/observation/briefs/settings', { minute: 8 * 60 + 45 }));
      await waitFor(() => expect(row('brief_daily').textContent).toContain('每天 08:45 后'));
    });

    it('has an ⓘ that says more than its line and is found by search', async () => {
      await mount('&group=privacy');
      await screen.findByRole('group', { name: '简报生成时间' });
      expect(tip('briefHour').length).toBeGreaterThan(20);
      expect(tip('briefHour')).not.toContain(row('briefHour').querySelector('[id$="-desc"]')?.textContent ?? '');
      expect(searchSettings('简报生成时间').map((r) => r.id)).toContain('briefHour');
      expect(searchSettings('时间').map((r) => r.id)).toContain('briefHour');
    });
  });

  describe('服务 › 网络 › 代理', () => {
    it('saves an http(s) proxy on blur as a backend setting, and names what is wrong with another form instead', async () => {
      await mount('&group=services');
      const field = await screen.findByRole('textbox', { name: '代理' });
      const save = vi.spyOn(window.agenticComplex!.settings, 'save');
      fireEvent.change(field, { target: { value: 'socks5://127.0.0.1:1080' } });
      await act(async () => void fireEvent.blur(field));
      expect(save).not.toHaveBeenCalled();
      expect(row('proxy').textContent).toContain('须以 http://');
      fireEvent.change(field, { target: { value: ' http://127.0.0.1:7890 ' } });
      await act(async () => void fireEvent.blur(field));
      await waitFor(() => expect(save).toHaveBeenCalledWith({ proxy: 'http://127.0.0.1:7890' }));
      await waitFor(() => expect(row('proxy').textContent).toContain('重启后台后生效'));
      expect(row('proxy').textContent).not.toContain('要以 http://');
    });

    it('has an ⓘ, is found by search, and 恢复默认 leaves it', async () => {
      await mount('&group=services');
      await screen.findByRole('textbox', { name: '代理' });
      expect(tip('proxy').length).toBeGreaterThan(20);
      expect(searchSettings('代理').map((r) => r.id)).toContain('proxy');
      expect(searchSettings('proxy').map((r) => r.id)).toContain('proxy');
      const save = vi.spyOn(window.agenticComplex!.settings, 'save');
      const field = screen.getByRole('textbox', { name: '代理' });
      fireEvent.change(field, { target: { value: 'http://127.0.0.1:7890' } });
      await act(async () => void fireEvent.blur(field));
      await waitFor(() => expect(save).toHaveBeenCalledWith({ proxy: 'http://127.0.0.1:7890' }));
      cleanup();
      await mount('&group=data');
      await click(await screen.findByRole('button', { name: /恢复默认…/ }));
      await click(await screen.findByRole('button', { name: '恢复默认' }));
      await waitFor(() => expect(save.mock.calls.length).toBeGreaterThan(1));
      for (const [changes] of save.mock.calls.slice(1)) expect(Object.keys(changes)).not.toContain('proxy');
    });
  });
});

describe('groups follow live state and the agentd-off lock', () => {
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

  function mountWithRouter(node: ReactNode, initial = '/?still=1') {
    const root = createRootRoute({ component: () => <>{node}</> });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [initial] }) });
    return render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  }

  describe('data, 画面, about and motion token rows', () => {
    it('DataGroup keeps wipeLocalData on while agentdOff is true: the shell then runs agentd\'s offline reset', async () => {
      const bridge = createFakeBridge({ surface: 'main', still: true });
      const wipe = vi.spyOn(bridge.settings, 'wipeLocalData');
      window.agenticComplex = bridge;
      const native = await demoNative(null);
      function Host() {
        const model = useSettingsModel({}, { native });
        const ctx: SettingsCtxValue = {
          model, ro: false, agentdOff: true, hl: null, demo: null, item: null,
          caps: bridge.capabilities, native, runtime: null, runtimeChecking: false,
          recheckRuntime: async () => null, models: null, diag: diagView(null),
          blacklist: null, scopes: [], reload: () => {}, perms: PERMISSIONS,
          recheckPerms: async () => 'granted', goRow: () => {}, goPage: () => {},
        };
        return (
          <SettingsCtx.Provider value={ctx}>
            <DataGroup />
            {model.confirm && (
              <button type="button" onClick={() => void model.confirm?.onConfirm()}>
                {model.confirm.confirmLabel}
              </button>
            )}
          </SettingsCtx.Provider>
        );
      }
      render(<Host />);
      const delAll = within(document.querySelector('[data-row="delall"]') as HTMLElement).getByRole('button', { name: '删除全部…' });
      expect(delAll.getAttribute('aria-disabled')).not.toBe('true');
      await act(async () => fireEvent.click(delAll));
      expect(wipe).not.toHaveBeenCalled();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: '删除全部' })));
      expect(wipe).toHaveBeenCalledTimes(1);
    });

    it('画面 allows editing config rows while she is offline and keeps 调整镜头 disabled', async () => {
      const bridge = createFakeBridge({ surface: 'main', still: true });
      const save = vi.spyOn(bridge.settings, 'save');
      const s = await bridge.app.runtime();
      vi.spyOn(bridge.app, 'runtime').mockResolvedValue({ ...s, processes: { ...s.processes, avatar: { ...s.processes.avatar, state: 'stopped' } } });
      window.agenticComplex = bridge;
      mountWithRouter(<CharGroup tab="render" />);
      await screen.findByText('角色进程未运行，修改将在重启角色进程后生效');
      const adj = await screen.findByRole('button', { name: '调整镜头' });
      const sw = screen.getAllByRole('switch')[0]!;
      expect(adj.getAttribute('aria-disabled')).toBe('true');
      await act(async () => fireEvent.click(sw));
      expect(save).toHaveBeenCalled();
    });

    it('AboutGroup keeps 重启后台服务 visible when running; ActGroup has no jump to svc_motion; MotionTokenRow guards on motion_generation', async () => {
      const bridge = createFakeBridge({ surface: 'main', still: true });
      const realRequest = bridge.agentd.request.bind(bridge.agentd);
      let compatible = false;
      const req = vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
        if (path === '/motion/settings') return { status: 200, body: { backend: 'generated', token_set: method === 'GET' } } as never;
        if (path === '/motion/test') return {
          status: 200, body: compatible ? { ok: true, total_ms: 1480, model: 'SOMA adapter' } : { ok: false, reason: 'http_401' },
        } as never;
        return realRequest(method, path, body);
      });
      window.agenticComplex = bridge;
      const native = await demoNative(null);
      const goRow = vi.fn();
      function Host({ children }: { children: ReactNode }) {
        const model = useSettingsModel({}, { native });
        const ctx: SettingsCtxValue = {
          model, ro: false, agentdOff: false, hl: null, demo: null, item: null,
          caps: bridge.capabilities, native, runtime: null, runtimeChecking: false,
          recheckRuntime: async () => null, models: null, diag: diagView({}),
          blacklist: null, scopes: [], reload: () => {}, perms: PERMISSIONS,
          recheckPerms: async () => 'granted', goRow, goPage: () => {},
        };
        return <SettingsCtx.Provider value={ctx}>{children}</SettingsCtx.Provider>;
      }
      render(
        <QueryClientProvider client={createQueryClient()}>
          <Host>
            <AboutGroup />
            <ActGroup />
            <MotionTokenRow pending={false} />
          </Host>
        </QueryClientProvider>,
      );
      expect(await screen.findByRole('button', { name: '重启后台服务' })).toBeTruthy();
      expect(req.mock.calls.filter(([, p]) => p === '/motion/settings')).toEqual([]);
      act(() => pluginsOn('motion_generation'));
      // 动作服务 is configured on 服务 alone: the band has no jump row.
      expect(screen.queryByRole('button', { name: '前往配置' })).toBeNull();
      const testConnection = screen.getByRole('button', { name: '测试连接' });
      await waitFor(() => expect((testConnection as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(testConnection);
      expect(await screen.findByText('令牌无效')).toBeTruthy();
      expect(req.mock.calls.filter(([, p]) => p === '/motion/test').map(([m, , b]) => [m, b])).toEqual([['POST', {}]]);
      compatible = true;
      fireEvent.click(testConnection);
      expect(await screen.findByText('通过 │ 生成延迟 1480 ms │ SOMA adapter')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '移除' }));
      await waitFor(() => expect(screen.getByLabelText('动作服务令牌')).toBeTruthy());
      fireEvent.change(screen.getByLabelText('动作服务令牌'), { target: { value: ' draft ' } });
      fireEvent.click(testConnection);
      await waitFor(() => expect(req.mock.calls.filter(([, p]) => p === '/motion/test').at(-1)?.[2]).toEqual({ token: 'draft' }));
    });
  });

  describe('settings rows that follow live state', () => {
    async function host(children: ReactNode, setup: (b: ReturnType<typeof createFakeBridge>) => void = () => {}) {
      const bridge = createFakeBridge({ surface: 'main', still: true });
      setup(bridge);
      window.agenticComplex = bridge;
      const native = await demoNative(null);
      function Host({ children: c }: { children: ReactNode }) {
        const model = useSettingsModel({}, { native });
        const ctx: SettingsCtxValue = {
          model, ro: false, agentdOff: false, hl: null, demo: null, item: null,
          caps: bridge.capabilities, native, runtime: null, runtimeChecking: false,
          recheckRuntime: async () => null, models: null, diag: diagView({}),
          blacklist: null, scopes: [], reload: () => {}, perms: PERMISSIONS,
          recheckPerms: async () => 'granted', goRow: () => {}, goPage: () => {},
        };
        return <SettingsCtx.Provider value={ctx}>{c}</SettingsCtx.Provider>;
      }
      render(<Host>{children}</Host>);
    }

    it('lists ⌘N 派发任务 only while personal_agent is on', async () => {
      await host(<KeysGroup />);
      expect(document.querySelector('[data-row="hk_new"]')).toBeNull();
      cleanup();
      pluginsOn('personal_agent');
      await host(<KeysGroup />);
      expect(document.querySelector('[data-row="hk_new"]')).not.toBeNull();
    });

    it("About shows the restarted agentd's PID", async () => {
      setDevMode(true);
      let tell!: (s: RuntimeSnapshot) => void;
      await host(<AboutGroup />, (b) => {
        vi.spyOn(b.app, 'onRuntime').mockImplementation((cb) => ((tell = cb), () => {}));
        vi.spyOn(b.supervisor, 'state').mockResolvedValue({ agentd: { state: 'running', pid: 101 } } as never);
      });
      expect(await screen.findByText(/PID 101/)).toBeTruthy();
      act(() => tell({ processes: { agentd: { state: 'running', pid: 202 } } } as never));
      expect(screen.getByText(/PID 202/)).toBeTruthy();
      setDevMode(false);
    });
  });
});
