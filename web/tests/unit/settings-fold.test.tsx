// What 服务, 内核, 通知方式 and 系统权限 fold away or keep for 开发者模式 while the feature behind them is off or not in use.
import type { ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { RuntimeService } from '../../src/bridge/runtimeSnapshot';
import type { ServiceId, ServiceRecord } from '../../src/bridge/services';
import { createQueryClient } from '../../src/data/queryClient';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { PERMISSIONS } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { runtimeView, type RuntimeView } from '../../src/pages/settings/ctx';
import { SeeGroup } from '../../src/pages/settings/groups/See';
import { GeneralGroup } from '../../src/pages/settings/groups/General';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import { ServicesGroup } from '../../src/pages/settings/groups/Services';
import type { Native } from '../../src/pages/settings/native';
import { SettingsPage } from '../../src/pages/settings/Page';
import { DEFAULT_PLUGINS } from '../../src/shell/plugins';
import { rowShown, searchSettings } from '../../src/pages/settings/registry';
import type { WireModelSettings } from '../../src/pages/settings/wire';
import { setDevMode } from '../../src/shell/devMode';
import type { SettingsCtxValue } from '../../src/pages/settings/ctx';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';
import { openSteps, SettingsHost } from './settingsHarness';

configure({ asyncUtilTimeout: 3000 });

let native: Native;
let runtime: WireRuntimePublic;
let models: WireModelSettings;

beforeEach(async () => {
  localStorage.clear();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  native = await demoNative(null);
  const get = async <T,>(p: string) => (await window.agenticComplex!.agentd.request<T>('GET', p)).body as T;
  runtime = await get<WireRuntimePublic>('/character/runtime');
  models = await get<WireModelSettings>('/model/settings');
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

type Over = Partial<Omit<SettingsCtxValue, 'model'>>;
function Host({ children, ...over }: Over & { children: ReactNode }) {
  return (
    <SettingsHost native={native} {...over}>
      {children}
    </SettingsHost>
  );
}

const click = (el: Element) => act(async () => void fireEvent.click(el));
const row = (id: string) => document.querySelector(`[data-row="${id}"]`) as HTMLElement | null;

describe('服务 cards of a feature that is off or not in use', () => {
  const OFF: ServiceRecord = { mode: 'off', url: '', ssh_host: '', start_script: '', command: [], cwd: '' };
  const RECORDS: Record<ServiceId, ServiceRecord> = { tts: OFF, tts_api: OFF, tts_openai: OFF, motion: OFF, mocap: OFF, llm: OFF };
  const NONE: Record<ServiceId, RuntimeService | null> = { tts: null, tts_api: null, tts_openai: null, motion: null, mocap: null, llm: null };
  const draw = (over: Over = {}, records = RECORDS) =>
    render(
      <Host {...over}>
        <ServicesGroup ids={['tts', 'motion', 'mocap', 'llm']} records={records} runtimes={NONE} onStart={vi.fn()} onStop={vi.fn()} onRestart={vi.fn()} disabled={false} />
      </Host>,
    );
  const modes = (name: string) => screen.queryByRole('radiogroup', { name: `${name} 连接方式` });

  it('open a card whose feature is saved on and waits for the restart', () => {
    native = { ...native, saved: { ...native.saved, 'plugins.motion_generation': true } };
    draw();
    expect(modes('动作生成服务')).not.toBeNull();
    expect(modes('动捕服务')).toBeNull();
  });

  it('open a card when a link lands on a row inside it', () => {
    for (const [item, name] of [['motionToken', '动作生成服务'], ['motionBackend', '动作生成服务'], ['mocapToken', '动捕服务'], ['svc_motion_url', '动作生成服务']] as const) {
      draw({ item });
      expect(modes(name), item).not.toBeNull();
      cleanup();
    }
  });

  it('fold 动作生成服务 and 动捕服务 into one line each while their feature is off, saying where to turn it on', () => {
    draw();
    expect(modes('动作生成服务')).toBeNull();
    expect(modes('动捕服务')).toBeNull();
    expect(row('svc_motion')?.textContent).toBe('动作生成服务：在「功能」开启「动作生成」后可设置');
    expect(row('svc_mocap')?.textContent).toBe('动捕服务：在「功能」开启「视频动捕」后可设置');
  });

  it('show the whole card while the feature is on, or when search or a link lands on it', () => {
    pluginsOn('motion_generation');
    draw({ item: 'svc_mocap' });
    expect(modes('动作生成服务')).not.toBeNull();
    expect(modes('动捕服务')).not.toBeNull();
  });

  it('fold 自建模型接口 into a line saying when it is used, unless Pi runs on a 兼容 API or a link lands on it', () => {
    const LLM = '自建模型接口（兼容 API）';
    draw({ runtime: runtimeView(runtime) });
    expect(modes(LLM)).toBeNull();
    expect(row('svc_llm')?.textContent).toBe(`${LLM}：内核用 Pi、模型提供方选「兼容 API」时在这里设置`);
    cleanup();
    draw({ runtime: runtimeView({ ...runtime, backend: 'pi' }), models: { ...models, provider: 'compatible' } });
    expect(modes(LLM)).not.toBeNull();
    cleanup();
    draw({ runtime: runtimeView(runtime), item: 'svc_llm' });
    expect(modes(LLM)).not.toBeNull();
    cleanup();
    // A service still set up keeps its card, so its run controls stay in reach.
    draw({ runtime: runtimeView(runtime) }, { ...RECORDS, llm: { ...OFF, mode: 'url', url: 'http://10.0.0.5:8000/v1' } });
    expect(modes(LLM)).not.toBeNull();
  });

  it('stay found by search', () => {
    expect(searchSettings('动捕服务').map((r) => r.id)).toContain('svc_mocap');
    expect(searchSettings('Ollama').map((r) => r.id)).toContain('svc_llm');
  });
});

describe('内核 rows of the other kernels while 「AI 对话」 is off for them', () => {
  it('point at the 「AI 对话」 switch above and lead to it', async () => {
    pluginsOn('light_ai');
    const goRow = vi.fn();
    render(
      <Host runtime={runtimeView(runtime)} goRow={goRow}>
        <KernelGroup />
      </Host>,
    );
    openSteps();
    const acct = row('acct')!;
    expect(acct.textContent).toContain('打开上面的「AI 对话」');
    expect(acct.textContent).not.toContain('外部内核接入');
    await click(within(acct).getByRole('button', { name: '打开上面的「AI 对话」' }));
    expect(goRow).toHaveBeenCalledWith('plugins.light_ai');
  });

  it('leave no search result for a switch the page does not draw', () => {
    expect(searchSettings('内核桥接').map((r) => r.id)).not.toContain('plugins.harness_bridge');
  });
});

describe('内核 table', () => {
  const ready = (over: Partial<WireRuntimePublic> = {}): RuntimeView => runtimeView({ ...runtime, ...over });
  const toggle = () => screen.getByRole('button', { name: '更换内核' });

  it('folds into 更换内核 while the current kernel is ready, and opens on a click', async () => {
    pluginsOn();
    render(
      <Host runtime={ready()}>
        <KernelGroup />
      </Host>,
    );
    openSteps();
    expect(screen.queryByRole('grid', { name: '内核' })).toBeNull();
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    await click(toggle());
    expect(screen.getByRole('grid', { name: '内核' })).toBeTruthy();
  });

  it('stays open while the current kernel is not ready, and when search lands on it', () => {
    pluginsOn();
    render(
      <Host runtime={ready({ ready: false, error: 'native_login_required' })}>
        <KernelGroup />
      </Host>,
    );
    openSteps();
    expect(screen.getByRole('grid', { name: '内核' })).toBeTruthy();
    cleanup();
    render(
      <Host runtime={ready()} item="kernel">
        <KernelGroup />
      </Host>,
    );
    openSteps();
    expect(screen.getByRole('grid', { name: '内核' })).toBeTruthy();
  });
});

describe('内核 rows only troubleshooting needs', () => {
  const DEV = ['runsrc', 'exe', 'provider', 'apiBase', 'unpricedIn', 'unpricedOut'];
  const pi = () => runtimeView({ ...runtime, backend: 'pi', runtime_source: 'local' });

  it('show only in 开发者模式, values unchanged', async () => {
    pluginsOn();
    setDevMode(false);
    const { unmount } = render(
      <Host runtime={pi()} models={{ ...models, provider: 'anthropic' }}>
        <KernelGroup />
      </Host>,
    );
    openSteps();
    for (const id of DEV) expect(row(id), id).toBeNull();
    expect(screen.queryByRole('button', { name: /未计价模型估价/ })).toBeNull();
    for (const id of DEV) expect(rowShown(id, DEFAULT_PLUGINS, false), id).toBe(false);
    unmount();
    setDevMode(true);
    render(
      <Host runtime={pi()} models={{ ...models, provider: 'anthropic' }}>
        <KernelGroup />
      </Host>,
    );
    openSteps();
    for (const id of ['runsrc', 'exe', 'provider', 'apiBase']) expect(row(id), id).not.toBeNull();
    expect(screen.getByRole('button', { name: /未计价模型估价/ })).toBeTruthy();
  });

  it('show the one a fix button leads to outside 开发者模式 too', () => {
    pluginsOn();
    setDevMode(false);
    render(
      <Host runtime={runtimeView(runtime)} item="exe">
        <KernelGroup />
      </Host>,
    );
    openSteps();
    expect(row('exe')).not.toBeNull();
  });
});

describe('通知方式', () => {
  const same = (level: string) => ({ ...native, saved: { ...native.saved, n_done: level, n_appr: level, n_err: level, n_brief: level, n_remind: level } });

  it('is one row whose line names the one way every kind arrives, the kinds folded under it', () => {
    pluginsOn('personal_agent');
    native = same('card');
    render(
      <Host>
        <GeneralGroup />
      </Host>,
    );
    expect(within(row('n_done')!).getByText('所有通知：仅显示卡片')).toBeTruthy();
    expect(within(row('n_done')!).getByText('通知方式')).toBeTruthy();
    expect(screen.queryByRole('radiogroup', { name: '待批准' })).toBeNull();
  });

  it('says 按类型分别设置 once one kind differs, and writes that kind only', async () => {
    pluginsOn('personal_agent');
    native = same('card');
    render(
      <Host>
        <GeneralGroup />
      </Host>,
    );
    await click(screen.getByRole('button', { name: /各类通知/ }));
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    await click(within(screen.getByRole('radiogroup', { name: '待批准' })).getByRole('radio', { name: '待批准：卡片并提示音' }));
    expect(save).toHaveBeenCalledWith({ n_appr: 'sound' });
    expect(within(row('n_done')!).getByText('按类型分别设置')).toBeTruthy();
  });

  it('opens where search or a link lands on one kind', () => {
    pluginsOn('personal_agent');
    expect(searchSettings('待批准').map((r) => r.id)).toContain('n_appr');
    render(
      <Host item="n_appr">
        <GeneralGroup />
      </Host>,
    );
    expect(screen.getByRole('radiogroup', { name: '待批准' })).toBeTruthy();
  });
});

describe('通知方式 kinds whose source is off', () => {
  const kinds = () => [...document.querySelectorAll('[role="radiogroup"][data-row^="n_"]')].map((g) => g.getAttribute('aria-label'));
  const open = () => click(screen.getByRole('button', { name: /各类通知/ }));

  it('fold into one line while their feature is off; 完成, 简短消息 and 提醒 stay', async () => {
    render(
      <Host>
        <GeneralGroup />
      </Host>,
    );
    await open();
    expect(kinds()).toEqual(['完成', '简短消息', '提醒']);
    expect(screen.getByText('另有 2 类在对应功能开启后可设置')).toBeTruthy();
  });

  it('show while their feature is on, or when search lands on one', async () => {
    pluginsOn('personal_agent');
    render(
      <Host>
        <GeneralGroup />
      </Host>,
    );
    await open();
    expect(kinds()).toEqual(['完成', '待批准', '出错', '简短消息', '提醒']);
    expect(screen.queryByText(/在对应功能开启后可设置/)).toBeNull();
    cleanup();
    pluginsReset();
    render(
      <Host item="n_appr">
        <GeneralGroup />
      </Host>,
    );
    expect(kinds()).toContain('待批准');
    expect(searchSettings('审批').map((r) => r.id)).toContain('n_appr');
  });

  // agentd runs its sessions with 智能体会话 alone, and a failed one is a P1 announcement, an 出错 notice.
  it('show 待批准 and 出错 with 智能体会话 on alone', async () => {
    pluginsOn('coding_sessions');
    render(
      <Host>
        <GeneralGroup />
      </Host>,
    );
    await open();
    expect(kinds()).toEqual(['完成', '待批准', '出错', '简短消息', '提醒']);
  });
});

describe('系统权限 a feature that is off needs', () => {
  it('are listed but not counted as missing', async () => {
    // automation is denied, and only agent sessions and the outside kernels use it.
    render(
      <Host perms={PERMISSIONS}>
        <SeeGroup />
      </Host>,
    );
    expect(row('perms')!.textContent).toContain('开着的功能所需权限都已授予');
    await click(screen.getByRole('button', { name: /^各项权限/ }));
    const denied = row('automation')!.querySelector('[data-stub="StatusTag"]')!;
    expect(denied.textContent).toBe('未允许');
    const tone = denied.getAttribute('data-tone');
    cleanup();
    pluginsOn('coding_sessions');
    render(
      <Host perms={PERMISSIONS}>
        <SeeGroup />
      </Host>,
    );
    expect(row('perms')!.textContent).toContain('1 项未授权');
    expect(row('automation')!.querySelector('[data-stub="StatusTag"]')!.getAttribute('data-tone')).not.toBe(tone);
  });

  // The fake shell: 自动化（终端） denied, 自动化（浏览器） and 输入监控 undetermined.
  async function page() {
    await pluginsSaved();
    const root = createRootRoute({ component: SettingsPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1&group=privacy'] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(row('perms')?.textContent).toMatch(/已授予|未授权/));
  }
  const tabMark = () => within(screen.getByRole('tab', { name: /隐私与数据/ })).queryByRole('img', { name: /有需要注意的设置/ })?.getAttribute('aria-label') ?? null;

  it('give the 隐私与数据 tab no 需要注意 mark for them', async () => {
    await page();
    expect(tabMark()).toBeNull();
    for (const id of ['automation', 'browserAutomation', 'inputMonitoring']) expect(document.querySelector(`[data-row="${id}"] [data-k="attn"]`), id).toBeNull();
  });

  it('mark the tab once a feature that is on needs one, naming the permission and the feature', async () => {
    pluginsOn('screen_awareness');
    await page();
    await waitFor(() => expect(tabMark()).toBe('有需要注意的设置（自动化（浏览器）未允许，屏幕感知在用）'));
    expect(document.querySelector('[data-row="browserAutomation"] [data-k="attn"]')).not.toBeNull();
  });
});
