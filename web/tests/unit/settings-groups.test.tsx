import { Profiler, type ReactNode } from 'react';
import { act, cleanup, configure, fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { Capabilities } from '../../src/bridge/protocol';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { PERMISSIONS, WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative, routes } from '../../src/mock/settings';
import { runtimeView, useSettings, type RuntimeView } from '../../src/pages/settings/ctx';
import type { Native } from '../../src/pages/settings/native';
import { AboutGroup } from '../../src/pages/settings/groups/About';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import { HotkeyRow, KeysGroup, useHotkeyRecorder } from '../../src/pages/settings/groups/Keys';
import { SRowCompactScope } from '../../src/ui';
import { FeatureList } from '../../src/pages/features/List';
import { SeeGroup } from '../../src/pages/settings/groups/See';
import { Band } from '../../src/pages/settings/Band';
import { ProactiveRows, VoiceRows } from '../../src/pages/settings/groups/Speak';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';
import { FeatureRows, InFeatures, openSteps, SettingsHost } from './settingsHarness';
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { createQueryClient } from '../../src/data/queryClient';
import i18n from '../../src/i18n';
import { FeaturesPage } from '../../src/pages/features/Page';
import { DataSections } from '../../src/pages/settings/groups/Data';
import { diagView } from '../../src/pages/settings/diag';
import { SWITCH_RESTART_MS } from '../../src/pages/settings/flip';
import { pluginKey } from '../../src/shell/plugins';
import { MocapTokenRow, MotionTokenRow } from '../../src/pages/settings/groups/ServiceSecrets';

const SpeakGroup = () => (
  <>
    <Band plugin="voice">
      <VoiceRows />
    </Band>
    <ProactiveRows />
  </>
);

// findBy*/waitFor give up after 1 s by default, which a loaded gate machine can exceed between a click and its render.
configure({ asyncUtilTimeout: 3000 });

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

/** The signed-out kernel's login command, set to a short one or to none (agentd sends null for a bundled runtime). */
const withLogin = (r: RuntimeView, cmd: string | null = 'codex login'): RuntimeView => ({ ...r, runtimes: r.runtimes.map((x) => (x.id === r.selected ? { ...x, login_command: cmd } : x)) });

function Harness({ children, runtime = null }: { children: ReactNode; runtime?: RuntimeView | null }) {
  return <SettingsHost native={native} runtime={runtime}>{children}</SettingsHost>;
}

beforeEach(async () => {
  install();
  native = await demoNative(null);
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

describe('settings › 功能 and 隐私与数据', () => {
  it('renders coding-session consent off by default and saves its native setting, asking before deletion when switched off', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const consent = vi.spyOn(window.agenticComplex!.settings, 'confirmDestructive');
    render(
      <InFeatures>
        <Harness>
          <FeatureList />
          <FeatureRows />
        </Harness>
      </InFeatures>,
    );
    // The band is the reading's switch: on saves the reading on with it; it has no row of its own.
    expect(document.querySelector('[data-row="agent_sessions"]')).toBeNull();
    const toggle = await screen.findByRole('switch', { name: '智能体会话' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    await act(async () => fireEvent.click(toggle));
    expect(save).toHaveBeenCalledWith({ agent_sessions: true, 'plugins.coding_sessions': true });
    expect(consent).not.toHaveBeenCalled();
  });

  it('asks before 智能体会话 goes off, counting what its reading deletes, then writes both off; cancel writes nothing', async () => {
    native = { ...native, saved: { ...native.saved, 'plugins.coding_sessions': true, agent_sessions: true } };
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    const preview = vi.spyOn(window.agenticComplex!.settings, 'previewDestructive');
    const consent = vi.spyOn(window.agenticComplex!.settings, 'confirmDestructive');
    render(
      <InFeatures>
        <Harness>
          <FeatureList />
          <FeatureRows />
        </Harness>
      </InFeatures>,
    );
    const toggle = () => screen.getByRole('switch', { name: '智能体会话' });
    await screen.findByRole('switch', { name: '智能体会话' });
    await act(async () => fireEvent.click(toggle()));
    let dialog = await screen.findByRole('dialog');
    expect(preview).toHaveBeenCalledWith('agent_sessions');
    await waitFor(() => expect(dialog.textContent).toContain('将删除共 188 条已收集的智能体会话内容、屏幕观察记录和由此生成的记忆；全部日报和周报也会一并删除'));
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: '取消' })));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(save).not.toHaveBeenCalled();
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    await act(async () => fireEvent.click(toggle()));
    dialog = await screen.findByRole('dialog');
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: '关闭并删除' })));
    expect(consent).toHaveBeenCalledWith('agent_sessions');
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith({ agent_sessions: false, 'plugins.coding_sessions': false });
  });

  it('撤销 after turning 智能体会话 on puts its reading back too, asking first', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    render(
      <InFeatures>
        <Harness>
          <FeatureList />
          <FeatureRows />
        </Harness>
      </InFeatures>,
    );
    await act(async () => fireEvent.click(await screen.findByRole('switch', { name: '智能体会话' })));
    await act(async () => fireEvent.click(screen.getByTestId('toast-action')));
    const dialog = await screen.findByRole('dialog');
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: '关闭并删除' })));
    expect(save).toHaveBeenLastCalledWith({ agent_sessions: false, 'plugins.coding_sessions': false });
  });
});

describe('settings › 功能 › 语音', () => {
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
    const dialog = await screen.findByRole('dialog', { name: '仍要开启语音？' });
    expect(request).toHaveBeenCalledWith('GET', '/capabilities?voice_speed=1');
    expect(save).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: '仍然开启' })));
    expect(save).toHaveBeenCalledWith({ 'plugins.voice': true });
  });
});

describe('settings › 隐私与数据 › 遮蔽', () => {
  it('keeps saying what masking covers once this launch has counts, with the counts on the row itself', () => {
    const diag = { ...diagView(null), redactions: [{ label: '密钥', count: 2 }, { label: '邮箱', count: 5 }, { label: '电话', count: 0 }] };
    render(
      <SettingsHost native={native} diag={diag}>
        <SeeGroup />
      </SettingsHost>,
    );
    const row = (document.querySelector('[data-row="mask"]') as HTMLElement).textContent!;
    // On the page the description only shows in the two-line foot, which maskDesc fills: the counts must sit outside it.
    const desc = document.getElementById('set-mask-desc')!.textContent!;
    expect(desc).toContain('你自己打字或说的只遮密钥');
    expect(desc).not.toContain('本次启动已遮蔽');
    expect(row).toContain('本次启动已遮蔽 密钥 2 │ 邮箱 5 │ 电话 0');
    expect(row.match(/截图像素不遮蔽/g)).toHaveLength(1);
  });
});

describe('settings › 隐私与数据 › 系统权限', () => {
  // The section is one summary line and a fold of a row per permission, open by itself while one is missing.
  const unfold = async () => expect(screen.getByRole('button', { name: /^各项权限/ }).getAttribute('aria-expanded')).toBe('true');

  it('flies the drag card from「打开系统设置」for a list that takes the app, and reads the row again once it is granted', async () => {
    const perms = window.agenticComplex!.permissions;
    const guide = vi.spyOn(perms, 'guide').mockResolvedValue('granted');
    const open = vi.spyOn(perms, 'openSettings');
    const recheck = vi.fn(async () => 'granted' as const);
    render(
      <SettingsHost native={native} perms={PERMISSIONS.map((p) => ({ ...p, state: p.kind === 'accessibility' ? 'notDetermined' : 'granted' }))} recheckPerms={recheck}>
        <SeeGroup />
      </SettingsHost>,
    );
    await unfold();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '打开系统设置' })));
    expect(guide).toHaveBeenCalledWith('accessibility', expect.objectContaining({ width: expect.any(Number), height: expect.any(Number) }));
    expect(open).not.toHaveBeenCalled();
    expect(recheck).toHaveBeenCalledWith('accessibility');
    expect(screen.getByTestId('toast').textContent).toContain('已授予');
  });
});

describe('settings › 启动与关于', () => {
  it('says why 复制诊断信息 failed when the shell has it, and 不支持 only when it does not', async () => {
    const action = vi.spyOn(window.agenticComplex!.app, 'action').mockRejectedValue(Object.assign(new Error('failed'), { code: 'failed', detail: 'clipboard' }));
    render(
      <Harness>
        <AboutGroup />
      </Harness>,
    );
    const copy = within(document.querySelector('[data-row="copydiag"]') as HTMLElement).getByRole('button', { name: '复制' });
    await act(async () => fireEvent.click(copy));
    expect(screen.getByTestId('toast').textContent).toMatch(/^未能完成「复制诊断信息」：.+。请稍后重试/);
    action.mockRejectedValue(Object.assign(new Error('not_implemented'), { code: 'not_implemented' }));
    await act(async () => fireEvent.click(copy));
    expect(screen.getByTestId('toast').textContent).toBe('当前环境暂不支持复制诊断信息');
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

  it('复制诊断信息 that the shell cannot do says what every other entry for it says', async () => {
    vi.spyOn(window.agenticComplex!.app, 'action').mockRejectedValue({ code: 'not_implemented', detail: 'copy_diagnostics' });
    try {
      await act(() => i18n.changeLanguage('en'));
      const { container } = render(
        <Harness>
          <AboutGroup />
        </Harness>,
      );
      const row = container.querySelector('[data-row="copydiag"]') as HTMLElement;
      await act(async () => fireEvent.click(within(row).getByRole('button', { name: 'Copy' })));
      expect(screen.getByTestId('toast').textContent).toBe(i18n.t('features:fix.copyUnsupported'));
    } finally {
      await act(() => i18n.changeLanguage('zh-Hans'));
    }
  });

  it('keeps every key in a row of 关于 and 按键 at the 27 px inline height, so those rows are 44 high like their neighbours', () => {
    const { container } = render(
      <Harness>
        <AboutGroup />
        <KeysGroup />
        <DataSections />
      </Harness>,
    );
    const sizes = (row: string) => [...container.querySelectorAll<HTMLElement>(`[data-row="${row}"] [data-stub="Btn"]`)].map((b) => b.dataset.size);
    for (const row of ['update', 'copydiag', 'logdir', 'onb', 'fonts', 'agentd', 'devparams', 'reset', 'hk_quick', 'feature-voice', 'datadir', 'delall']) {
      expect(sizes(row).length, row).toBeGreaterThan(0);
      expect(sizes(row), row).toEqual(sizes(row).map(() => 'sm'));
    }
    expect(sizes('hk_quick')).toHaveLength(2);
  });

  it('leaves a global key row in the feature details column at the column\'s xs keys', () => {
    const CompactKeys = () => {
      const rec = useHotkeyRecorder();
      return (
        <SRowCompactScope>
          <HotkeyRow id="hk_quick" rec={rec} />
        </SRowCompactScope>
      );
    };
    const { container } = render(
      <Harness>
        <CompactKeys />
      </Harness>,
    );
    const sizes = [...container.querySelectorAll<HTMLElement>('[data-row="hk_quick"] [data-stub="Btn"]')].map((b) => b.dataset.size);
    expect(sizes).toEqual(['xs', 'xs']);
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
    openSteps();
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
    openSteps();
    expect(within(row()).getByText('请在浏览器中完成登录后返回')).toBeTruthy();
    expect(within(row()).getByRole('button', { name: '取消登录' })).toBeTruthy();
    cleanup();
    render(
      <Harness runtime={claude({ product_login: { ...signedIn, error: 'login_denied', detail: 'Use the other client' } })}>
        <KernelGroup />
      </Harness>,
    );
    openSteps();
    expect(within(row()).getByText(/：Use the other client$/)).toBeTruthy();
    cleanup();
    render(
      <Harness runtime={claude({ product_login: { ...signedIn, error: 'login_flow_vanished' } })}>
        <KernelGroup />
      </Harness>,
    );
    openSteps();
    expect(row().textContent).not.toContain('login_flow_vanished');
    expect(within(row()).getByText('登录没有完成，原因未知。请再登录一次；仍不行请在「设置 › 关于」复制诊断信息')).toBeTruthy();
    cleanup();
    render(
      <Harness runtime={claude({ auth_source: 'existing_login' })}>
        <KernelGroup />
      </Harness>,
    );
    openSteps();
    expect(row()).toBeNull();
  });

  it('runs the login command in a terminal when the shell can', async () => {
    const run = vi.spyOn(window.agenticComplex!.open, 'runInTerminal');
    const runtime = withLogin(await loggedOutRuntime());
    render(
      <Harness runtime={runtime}>
        <KernelGroup />
      </Harness>,
    );
    openSteps();
    await act(async () => fireEvent.click(screen.getAllByRole('button', { name: '在终端运行' })[0]!));
    expect(run).toHaveBeenCalledWith('codex login');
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
    openSteps();
    const exe = () => screen.getByText('可执行文件').closest('[data-row]')!.querySelector('code')!.textContent;
    const draft = () => JSON.parse(screen.getByTestId('draft').textContent ?? '{}') as Record<string, unknown>;
    const row = (name: string) => screen.getByRole('radio', { name }).closest('tr')!;
    expect(exe()).toBe('/opt/homebrew/bin/codex');
    // 工作区 has its own 选择 under the band too.
    await act(async () => fireEvent.click(within(screen.getByText('可执行文件').closest('[data-row]') as HTMLElement).getByRole('button', { name: '选择' })));
    expect(draft()).toEqual({ exe: '/usr/local/bin/codex' });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '更换 AI 引擎' })));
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

  it('reads no ACP agents while harness_bridge is off', async () => {
    pluginsOn('light_ai');
    render(
      <Harness runtime={acp()}>
        <KernelGroup />
      </Harness>,
    );
    openSteps();
    await act(async () => {});
    expect(refresh).toEqual([]);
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
    openSteps();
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
    expect(request).toHaveBeenCalledWith('PUT', '/character/runtime', expect.objectContaining({ backend: 'claude' }), undefined);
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
    openSteps();
    const grid = await screen.findByRole('grid', { name: 'ACP 智能体' });
    const [claude] = within(grid).getAllByRole('row').slice(1);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '更多（需下载）' })));
    const [gemini] = within(screen.getByRole('grid', { name: '更多（需下载）' })).getAllByRole('row').slice(1);
    expect(within(claude!).getByRole('radio').getAttribute('aria-checked')).toBe('true');
    expect(within(claude!).getByRole('radio').getAttribute('aria-disabled')).toBeNull();
    expect(within(claude!).getByText('直连模式')).toBeTruthy();
    await act(async () => fireEvent.click(within(gemini!).getByRole('button', { name: '安装' })));
    expect(screen.getByTestId('toast').textContent).toBe('安装 Gemini CLI 失败：本机未安装 npm 或 uv');
  });

  it('says a failed 重新检测 over the last list, and that an install is under way until it ends', async () => {
    let installed: (r: { status: number; body: unknown }) => void = () => {};
    window.agenticComplex = createFakeBridge({
      surface: 'main',
      still: true,
      routes: [
        { method: 'GET', path: '/character/acp/agents', handler: ({ query }) => (query.get('refresh') ? { status: 503, body: { error: 'runtime_unavailable' } } : { status: 200, body: AGENTS }) },
        { method: 'POST', path: '/character/acp/install', handler: () => new Promise((r) => (installed = r)) },
      ],
    });
    render(
      <Harness runtime={acp({ acp_agent: 'claude-acp' })}>
        <KernelGroup />
      </Harness>,
    );
    openSteps();
    const grid = await screen.findByRole('grid', { name: 'ACP 智能体' });
    const slab = grid.closest('[data-row="acpAgent"]') as HTMLElement;
    await act(async () => fireEvent.click(within(slab).getByRole('button', { name: '重新检测' })));
    expect(slab.textContent).toMatch(/未能重新检测：.+。下面是上次的结果，可稍后重试/);
    expect(screen.getByRole('grid', { name: 'ACP 智能体' })).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '更多（需下载）' })));
    const [gemini] = within(screen.getByRole('grid', { name: '更多（需下载）' })).getAllByRole('row').slice(1);
    await act(async () => fireEvent.click(within(gemini!).getByRole('button', { name: '安装' })));
    expect(screen.getByTestId('toast').textContent).toBe('正在安装 Gemini CLI，可能需要几分钟，完成后会提示');
    await act(async () => installed({ status: 200, body: { ok: true, agent_id: 'gemini', command: ['npm'], exit: 0, output_tail: '' } }));
    expect(screen.getByTestId('toast').textContent).toBe('已安装 Gemini CLI');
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
    openSteps();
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
    openSteps();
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
    openSteps();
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
    const router = createRouter({ routeTree: createRootRoute({ component: FeaturesPage }), history: createMemoryHistory({ initialEntries: [`/?still=1&view=list${search}`] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  }

  const row = (id: string) => document.querySelector(`[data-row="${id}"]`) as HTMLElement;
  const click = (el: Element) => act(async () => void fireEvent.click(el));

  describe('功能 › 每日简报 › 简报时间', () => {
    it('picks the time agentd writes the briefs after, to the minute, through POST /observation/briefs/settings', async () => {
      const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
      await mount('&item=briefHour');
      const hour = await screen.findByRole('group', { name: '简报生成时间' });
      const selectHour = await within(hour).findByRole('button', { name: '选择简报生成时间' });
      expect(hour.textContent).toContain('09:00');
      await click(selectHour);
      const list = screen.getByRole('listbox', { name: '简报生成时间 时' });
      expect(within(list).getAllByRole('option')).toHaveLength(24);
      await click(within(list).getByRole('option', { name: '08' }));
      await click(within(screen.getByRole('listbox', { name: '简报生成时间 分' })).getByRole('option', { name: '45' }));
      await waitFor(() => expect(request).toHaveBeenCalledWith('POST', '/observation/briefs/settings', { minute: 8 * 60 + 45 }, undefined));
      await waitFor(() => expect(row('brief_weekly').textContent).toContain('每周 08:45 后'));
    });

    it('says why the brief settings were not read, and reads them again when the page is opened again', async () => {
      const bridge = window.agenticComplex!;
      const real = bridge.agentd.request.bind(bridge.agentd);
      let fail = true;
      vi.spyOn(bridge.agentd, 'request').mockImplementation((m, p, b, h) =>
        fail && m === 'GET' && p === '/observation/briefs/settings' ? Promise.resolve({ status: 0, body: null, error: { code: 'offline' } } as never) : real(m, p, b, h));
      await mount('&item=briefHour');
      await waitFor(() => expect(row('brief_weekly')).not.toBeNull());
      expect(await within(row('brief_weekly')).findByTitle('未能读取「启用每周简报」：后台服务未运行。点「重试」再读一次')).toBeTruthy();
      fail = false;
      cleanup();
      await mount('&item=briefHour');
      expect(await screen.findByRole('switch', { name: '启用每周简报' })).toBeTruthy();
    });

    it('offers 重试 when the brief settings were not read, and shows them once the second read succeeds', async () => {
      const bridge = window.agenticComplex!;
      const real = bridge.agentd.request.bind(bridge.agentd);
      let fail = true;
      const request = vi.spyOn(bridge.agentd, 'request').mockImplementation((m, p, b, h) =>
        fail && m === 'GET' && p === '/observation/briefs/settings' ? Promise.resolve({ status: 0, body: null, error: { code: 'offline' } } as never) : real(m, p, b, h));
      const reads = () => request.mock.calls.filter(([m, p]) => m === 'GET' && p === '/observation/briefs/settings').length;
      await mount('&item=briefHour');
      await waitFor(() => expect(row('brief_weekly')).not.toBeNull());
      const retry = await within(row('brief_weekly')).findByRole('button', { name: '重试' });
      expect(reads()).toBe(1);
      fail = false;
      await click(retry);
      expect(reads()).toBe(2);
      expect(await screen.findByRole('switch', { name: '启用每周简报' })).toBeTruthy();
      expect(row('brief_weekly').textContent).not.toContain('未读取');
      expect(within(row('brief_weekly')).queryByRole('button', { name: '重试' })).toBeNull();
    });

    // The backend restarts into a 每日简报 just turned on and answers no brief settings until it is back.
    describe('while the restart 每日简报 was just turned on with runs', () => {
      let fail = true;
      beforeEach(() => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        fail = true;
        localStorage.setItem('ef.settings.pendingRestart', JSON.stringify({ [pluginKey('daily_brief')]: { at: Date.now(), old: false } }));
        const bridge = window.agenticComplex!;
        const real = bridge.agentd.request.bind(bridge.agentd);
        vi.spyOn(bridge.agentd, 'request').mockImplementation((m, p, b, h) =>
          fail && m === 'GET' && p === '/observation/briefs/settings' ? Promise.resolve({ status: 503, body: { error: 'observation_briefs_unavailable' }, error: { code: 'observation_briefs_unavailable' } } as never) : real(m, p, b, h));
      });
      afterEach(() => {
        vi.useRealTimers();
        localStorage.removeItem('ef.settings.pendingRestart');
      });

      it('says the rows are being turned on, not that they were not read, and shows them once the backend answers', async () => {
        await mount('&item=briefHour');
        await waitFor(() => expect(row('brief_weekly')?.textContent).toContain('正在开启…'));
        expect(row('briefHour').textContent).toContain('正在开启…');
        expect(row('brief_weekly').textContent).not.toContain('未读取');
        expect(within(row('brief_weekly')).queryByRole('button', { name: '重试' })).toBeNull();
        fail = false;
        await act(() => vi.advanceTimersByTimeAsync(SWITCH_RESTART_MS));
        expect(await screen.findByRole('switch', { name: '启用每周简报' })).toBeTruthy();
      });

      it('offers 重试 once the restart window is over and the rows still cannot be read', async () => {
        await mount('&item=briefHour');
        await waitFor(() => expect(row('brief_weekly')?.textContent).toContain('正在开启…'));
        await act(() => vi.advanceTimersByTimeAsync(SWITCH_RESTART_MS));
        expect(await within(row('brief_weekly')).findByRole('button', { name: '重试' })).toBeTruthy();
        expect(row('brief_weekly').textContent).not.toContain('正在开启…');
      });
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
    vi.useRealTimers();
    vi.restoreAllMocks();
    pluginsReset();
    delete window.agenticComplex;
    window.location.hash = '';
  });

  describe('data, 画面, about and motion token rows', () => {
    it('DataSections keeps wipeLocalData on while agentdOff is true: the shell then runs agentd\'s offline reset', async () => {
      const bridge = createFakeBridge({ surface: 'main', still: true });
      const wipe = vi.spyOn(bridge.settings, 'wipeLocalData');
      window.agenticComplex = bridge;
      const native = await demoNative(null);
      render(<SettingsHost native={native} agentdOff><DataSections /></SettingsHost>);
      const delAll = within(document.querySelector('[data-row="delall"]') as HTMLElement).getByRole('button', { name: '删除全部' });
      expect(delAll.getAttribute('aria-disabled')).not.toBe('true');
      await act(async () => fireEvent.click(delAll));
      expect(wipe).not.toHaveBeenCalled();
      await act(async () => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '删除全部' })));
      expect(wipe).toHaveBeenCalledTimes(1);
    });

    it('AboutGroup keeps 重启后台服务 visible when running; MotionTokenRow guards on motion_generation', async () => {
      const bridge = createFakeBridge({ surface: 'main', still: true });
      const realRequest = bridge.agentd.request.bind(bridge.agentd);
      let compatible = false;
      const req = vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
        if (path === '/motion/settings') return { status: 200, body: { backend: 'generated', token_set: method === 'GET', ambient: false, parameters: {}, ranges: {} } } as never;
        if (path === '/motion/test') return {
          status: 200, body: compatible ? { ok: true, total_ms: 1480, model: 'SOMA adapter' } : { ok: false, reason: 'http_401' },
        } as never;
        return realRequest(method, path, body);
      });
      window.agenticComplex = bridge;
      const native = await demoNative(null);
      render(
        <SettingsHost native={native}>
          <AboutGroup />
          <MotionTokenRow pending={false} configured />
        </SettingsHost>,
      );
      expect(await screen.findByRole('button', { name: '重启后台服务' })).toBeTruthy();
      expect(req.mock.calls.filter(([, p]) => p === '/motion/settings')).toEqual([]);
      act(() => pluginsOn('motion_generation'));
      const testConnection = screen.getByRole('button', { name: '测试连接' });
      // Btn marks itself aria-disabled and ignores clicks until the token read is in; it never sets `disabled`.
      await waitFor(() => expect(testConnection.getAttribute('aria-disabled')).toBeNull());
      fireEvent.click(testConnection);
      expect(await screen.findByText('令牌无效')).toBeTruthy();
      expect(req.mock.calls.filter(([, p]) => p === '/motion/test').map(([m, , b]) => [m, b])).toEqual([['POST', {}]]);
      compatible = true;
      fireEvent.click(testConnection);
      expect(await screen.findByText('通过 │ 生成延迟 1480 ms │ SOMA adapter')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '移除' }));
      await waitFor(() => expect(screen.getByLabelText('动作生成服务令牌')).toBeTruthy());
      fireEvent.change(screen.getByLabelText('动作生成服务令牌'), { target: { value: ' draft ' } });
      fireEvent.click(testConnection);
      await waitFor(() => expect(req.mock.calls.filter(([, p]) => p === '/motion/test').at(-1)?.[2]).toEqual({ token: 'draft' }));
    });

    it('MotionTokenRow and MocapTokenRow drop a test reply that comes back after their token was removed and another saved', async () => {
      const bridge = createFakeBridge({ surface: 'main', still: true });
      const realRequest = bridge.agentd.request.bind(bridge.agentd);
      let reply = () => {};
      let held = new Promise<void>((r) => (reply = r));
      const tokenSet = (method: string, body: unknown) => method === 'GET' || Boolean((body as { token?: string } | undefined)?.token);
      vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
        if (path === '/motion/settings') return { status: 200, body: { backend: 'generated', token_set: tokenSet(method, body), ambient: false, parameters: {}, ranges: {} } } as never;
        if (path === '/motion/test') return held.then(() => ({ status: 200, body: { ok: true, total_ms: 1480, model: 'SOMA adapter' } }) as never);
        if (path === '/mocap/health') return held.then(() => ({ status: 200, body: { ok: true, configured: true, service_backend: 'gvhmr' } }) as never);
        // Answered here: the mock's saved mocap token outlives this test.
        if (path === '/mocap/settings') return { status: 200, body: { engine: 'auto', anime_style: true, include_hands: true, include_face: true, token_set: tokenSet(method, body) } } as never;
        return realRequest(method, path, body);
      });
      window.agenticComplex = bridge;
      pluginsOn('motion_generation', 'motion_capture');
      const native = await demoNative(null);
      for (const [rowId, field, ui] of [
        ['svc_motion_test', '动作生成服务令牌', <MotionTokenRow pending={false} configured />],
        ['svc_mocap_test', '动捕服务令牌', <MocapTokenRow pending={false} app={false} />],
      ] as const) {
        render(<SettingsHost native={native}>{ui}</SettingsHost>);
        const row = document.querySelector<HTMLElement>(`[data-row="${rowId}"]`)!;
        const remove = await screen.findByRole('button', { name: '移除' });
        await waitFor(() => expect(remove.getAttribute('aria-disabled')).toBeNull());
        fireEvent.click(within(row).getByRole('button', { name: /^测试/ }));
        fireEvent.click(remove);
        await waitFor(() => expect(screen.getByLabelText(field)).toBeTruthy());
        fireEvent.change(screen.getByLabelText(field), { target: { value: 'new-token' } });
        fireEvent.click(screen.getByRole('button', { name: '保存' }));
        await screen.findByRole('button', { name: '移除' });
        await act(async () => reply());
        expect(row.querySelector('[data-stub="StatusTag"]')).toBeNull();
        cleanup();
        held = new Promise<void>((r) => (reply = r));
      }
    });

    it('MocapTokenRow says in words what failed in its short tag and what to do in a note under the row, never agentd\'s reason code', async () => {
      const bridge = createFakeBridge({ surface: 'main', still: true });
      const realRequest = bridge.agentd.request.bind(bridge.agentd);
      let read = false;
      let reason = 'no_service';
      vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
        if (path === '/mocap/health') return { status: 200, body: { ok: false, configured: false, reason } } as never;
        const r = await realRequest(method, path, body);
        if (path === '/mocap/settings') read = true;
        return r;
      });
      window.agenticComplex = bridge;
      pluginsOn('motion_capture');
      render(
        <SettingsHost native={await demoNative(null)}>
          <MocapTokenRow pending={false} app />
        </SettingsHost>,
      );
      // The settings read clears a test result, so the test runs after it.
      await waitFor(() => expect(read).toBe(true));
      await act(async () => {});
      const row = () => document.querySelector<HTMLElement>('[data-row="svc_mocap_test"]')!;
      const tag = () => row().querySelector('[data-stub="StatusTag"]')?.textContent ?? '';
      // The tag is a pill that never wraps: a sentence in it pushes the row's title out.
      for (const [why, short, next] of [
        ['no_service', '未配置动捕服务', /内置的动捕组件还没有安装.*「动捕组件」一行安装/],
        ['weights_missing', '动捕服务缺少模型权重', /没有模型权重.*放好权重并重启服务/],
        ['unreachable', '无法连接', /请确认服务已启动、地址填写正确/],
      ] as const) {
        reason = why;
        fireEvent.click(screen.getByRole('button', { name: '测试' }));
        await waitFor(() => expect(tag()).toBe(short));
        expect(within(row()).getByText(next)).toBeTruthy();
        expect(row().textContent).not.toContain(why);
      }
    });

    it('MocapTokenRow on 应用内置 with no version published for this computer says to connect another service, not to install', async () => {
      const bridge = createFakeBridge({ surface: 'main', still: true });
      const realRequest = bridge.agentd.request.bind(bridge.agentd);
      let read = false;
      vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
        if (path === '/mocap/health') return { status: 200, body: { ok: false, configured: false, reason: 'no_service' } } as never;
        const r = await realRequest(method, path, body);
        if (path === '/mocap/settings') read = true;
        return r;
      });
      window.agenticComplex = bridge;
      pluginsOn('motion_capture');
      render(
        <SettingsHost native={await demoNative(null)}>
          <MocapTokenRow pending={false} app unpublished />
        </SettingsHost>,
      );
      await waitFor(() => expect(read).toBe(true));
      await act(async () => {});
      fireEvent.click(screen.getByRole('button', { name: '测试' }));
      const row = document.querySelector<HTMLElement>('[data-row="svc_mocap_test"]')!;
      await waitFor(() => expect(within(row).getByText(/选「地址」「SSH」或「本机命令」/)).toBeTruthy());
      expect(row.textContent).not.toContain('安装');
    });

    it('MocapTokenRow drops the last result while a new test runs', async () => {
      const bridge = createFakeBridge({ surface: 'main', still: true });
      const realRequest = bridge.agentd.request.bind(bridge.agentd);
      let read = false;
      let tests = 0;
      vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
        if (path === '/mocap/health') return (tests++ === 0 ? { status: 200, body: { ok: false, configured: true, reason: 'unreachable' } } : new Promise<never>(() => {})) as never;
        const r = await realRequest(method, path, body);
        if (path === '/mocap/settings') read = true;
        return r;
      });
      window.agenticComplex = bridge;
      pluginsOn('motion_capture');
      render(
        <SettingsHost native={await demoNative(null)}>
          <MocapTokenRow pending={false} app />
        </SettingsHost>,
      );
      await waitFor(() => expect(read).toBe(true));
      await act(async () => {});
      const row = () => document.querySelector<HTMLElement>('[data-row="svc_mocap_test"]')!;
      fireEvent.click(screen.getByRole('button', { name: '测试' }));
      await waitFor(() => expect(row().textContent).toContain('无法连接'));
      fireEvent.click(screen.getByRole('button', { name: '测试' }));
      await act(async () => {});
      expect(row().textContent).not.toContain('无法连接');
    });

    it('MocapTokenRow on a service the user runs tells them to connect it when none is set up', async () => {
      const bridge = createFakeBridge({ surface: 'main', still: true });
      const realRequest = bridge.agentd.request.bind(bridge.agentd);
      let read = false;
      vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
        if (path === '/mocap/health') return { status: 200, body: { ok: false, configured: false, reason: 'no_service' } } as never;
        const r = await realRequest(method, path, body);
        if (path === '/mocap/settings') read = true;
        return r;
      });
      window.agenticComplex = bridge;
      pluginsOn('motion_capture');
      render(
        <SettingsHost native={await demoNative(null)}>
          <MocapTokenRow pending={false} app={false} />
        </SettingsHost>,
      );
      await waitFor(() => expect(read).toBe(true));
      await act(async () => {});
      fireEvent.click(screen.getByRole('button', { name: '测试' }));
      const row = document.querySelector<HTMLElement>('[data-row="svc_mocap_test"]')!;
      await waitFor(() => expect(within(row).getByText(/选「地址」「SSH」或「本机命令」.*点「应用」后再测试/)).toBeTruthy());
    });

    it('MocapTokenRow does not test the saved token while another one is typed, and says to save it first', async () => {
      const req = vi.spyOn(window.agenticComplex!.agentd, 'request');
      pluginsOn('motion_capture');
      render(
        <SettingsHost native={await demoNative(null)}>
          <MocapTokenRow pending={false} app={false} />
        </SettingsHost>,
      );
      await waitFor(() => expect(screen.getByLabelText('动捕服务令牌').hasAttribute('disabled')).toBe(false));
      fireEvent.change(screen.getByLabelText('动捕服务令牌'), { target: { value: 'abc' } });
      const test = screen.getByRole('button', { name: '测试' });
      fireEvent.click(test);
      await act(async () => {});
      expect(req.mock.calls.filter(([, p]) => p === '/mocap/health')).toEqual([]);
      expect(document.getElementById(test.getAttribute('aria-describedby') ?? '')?.textContent).toBe('测试只用已保存的令牌，请先保存输入的令牌再测试');
    });

    it('MotionTokenRow says why the service settings were not read', async () => {
      pluginsOn('motion_generation');
      const request = window.agenticComplex!.agentd.request.bind(window.agenticComplex!.agentd);
      vi.spyOn(window.agenticComplex!.agentd, 'request').mockImplementation(async (method, path, body) =>
        path === '/motion/settings' ? ({ status: 503, body: { error: 'no_motion' }, error: { code: 'no_motion' } } as never) : request(method, path, body));
      render(<Harness><MotionTokenRow pending={false} configured /></Harness>);
      await waitFor(() => expect(document.querySelector('[data-row="motionToken"]')!.textContent).toContain('后台服务尚未启用这项服务'));
      expect(document.querySelector('[data-row="motionToken"]')!.textContent).not.toContain('未接受此项修改');
    });

    it('MotionTokenRow holds its other switches and the token while 实时生成 is being saved', async () => {
      window.location.hash = '#/features?demo=motion-generated';
      pluginsOn('motion_generation');
      const request = window.agenticComplex!.agentd.request.bind(window.agenticComplex!.agentd);
      vi.spyOn(window.agenticComplex!.agentd, 'request').mockImplementation((method, path, body) =>
        method === 'PUT' && path === '/motion/settings' ? new Promise(() => {}) : request(method, path, body));
      render(<Harness><MotionTokenRow pending={false} configured /></Harness>);
      const realtime = screen.getByRole('switch', { name: '对话实时动作生成' });
      await waitFor(() => expect(realtime.getAttribute('aria-checked')).toBe('true'));
      const ambient = screen.getByRole('switch', { name: '空闲时构思新动作' });
      expect(ambient.getAttribute('aria-disabled')).not.toBe('true');
      fireEvent.click(realtime);
      await waitFor(() => expect(ambient.getAttribute('aria-disabled')).toBe('true'));
      const token = within(document.querySelector<HTMLElement>('[data-row="motionToken"]')!);
      expect((token.queryByRole('button', { name: '移除' }) ?? token.getByLabelText('动作生成服务令牌')).matches('[disabled], [aria-disabled="true"]')).toBe(true);
    });

    it('MotionTokenRow saves a typed number with the others, sends none out of range, and 恢复默认 sends an empty set', async () => {
      window.location.hash = '#/features?demo=motion-generated';
      pluginsOn('motion_generation');
      const req = vi.spyOn(window.agenticComplex!.agentd, 'request');
      const saved = () => req.mock.calls.filter(([m, p]) => m === 'PUT' && p === '/motion/settings').map(([, , b]) => b);
      const type = (name: string, value: string) => {
        const box = screen.getByRole('spinbutton', { name });
        fireEvent.change(box, { target: { value } });
        fireEvent.blur(box);
      };
      render(<Harness><MotionTokenRow pending={false} configured /></Harness>);
      const steps = await screen.findByRole<HTMLInputElement>('spinbutton', { name: '去噪步数' });
      await waitFor(() => expect(steps.disabled).toBe(false));
      const reset = screen.getByRole('button', { name: '恢复默认' });
      expect(steps.value).toBe('8');
      expect(reset.getAttribute('aria-disabled')).toBe('true');
      type('去噪步数', '6');
      await waitFor(() => expect(saved()).toEqual([{ backend: 'generated', parameters: { steps: 6 } }]));
      type('去噪步数', '12');
      expect(document.querySelector('[data-row="motionSteps"]')!.textContent).toContain('请输入 1–10 之间的数值');
      expect(saved()).toHaveLength(1);
      type('听从描述的程度', '2.5');
      await waitFor(() => expect(saved().at(-1)).toEqual({ backend: 'generated', parameters: { steps: 6, text_weight: 2.5 } }));
      await waitFor(() => expect(reset.getAttribute('aria-disabled')).toBeNull());
      fireEvent.click(reset);
      await waitFor(() => expect(saved().at(-1)).toEqual({ backend: 'generated', parameters: {} }));
      await waitFor(() => expect(steps.value).toBe('8'));
    });

    it('MotionTokenRow keeps a newer number when an earlier save answers late, and opens the numbers once the service answers', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      pluginsOn('motion_generation');
      let ranges = {};
      const answers: Array<() => void> = [];
      const sent: unknown[] = [];
      const reply = (parameters: object) => ({ status: 200, body: { backend: 'generated', token_set: false, ambient: false, parameters, ranges } }) as never;
      vi.spyOn(window.agenticComplex!.agentd, 'request').mockImplementation((method, _path, body) => {
        if (method === 'GET') return Promise.resolve(reply({}));
        const { parameters } = body as { parameters: object };
        sent.push(parameters);
        return new Promise((done) => answers.push(() => done(reply(parameters))));
      });
      const type = (name: string, value: string) => {
        const box = screen.getByRole('spinbutton', { name });
        fireEvent.change(box, { target: { value } });
        fireEvent.blur(box);
      };
      render(<Harness><MotionTokenRow pending={false} configured /></Harness>);
      const steps = await screen.findByRole<HTMLInputElement>('spinbutton', { name: '去噪步数' });
      expect(steps.disabled).toBe(true);
      const weight = { min: 0, max: 5, default: 2 };
      ranges = { steps: { min: 1, max: 10, default: 8 }, text_weight: weight, path_weight: weight };
      await act(() => vi.advanceTimersByTimeAsync(3100));
      expect(steps.disabled).toBe(false);
      type('去噪步数', '6');
      type('听从描述的程度', '2.5');
      await act(async () => answers[0]!());
      type('听从路线的程度', '3');
      expect(sent.at(-1)).toEqual({ steps: 6, text_weight: 2.5, path_weight: 3 });
    });

    it('MotionTokenRow draws nothing again while each read still finds no ranges, and opens the numbers on the read that does', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      pluginsOn('motion_generation');
      let ranges = {};
      vi.spyOn(window.agenticComplex!.agentd, 'request').mockImplementation(async () => ({ status: 200, body: { backend: 'generated', token_set: false, ambient: false, parameters: {}, ranges } }) as never);
      let commits = 0;
      render(<Profiler id="motion" onRender={() => void (commits += 1)}><Harness><MotionTokenRow pending={false} configured /></Harness></Profiler>);
      const steps = await screen.findByRole<HTMLInputElement>('spinbutton', { name: '去噪步数' });
      await act(() => vi.advanceTimersByTimeAsync(100));
      const before = commits;
      await act(() => vi.advanceTimersByTimeAsync(9100));
      expect(commits).toBe(before);
      ranges = { steps: { min: 1, max: 10, default: 8 } };
      await act(() => vi.advanceTimersByTimeAsync(3000));
      expect(steps.disabled).toBe(false);
      vi.useRealTimers();
    });
  });
});
