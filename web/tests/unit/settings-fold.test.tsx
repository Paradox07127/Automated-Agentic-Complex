import type { ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { RuntimeService } from '../../src/bridge/runtimeSnapshot';
import { createQueryClient } from '../../src/data/queryClient';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { demoNative } from '../../src/mock/settings';
import { runtimeView } from '../../src/pages/settings/ctx';
import { GeneralGroup } from '../../src/pages/settings/groups/General';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import { ServicesGroup } from '../../src/pages/settings/groups/Services';
import type { Native } from '../../src/pages/settings/native';
import { SettingsPage } from '../../src/pages/settings/Page';
import { setDevMode } from '../../src/shell/devMode';
import type { SettingsCtxValue } from '../../src/pages/settings/ctx';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';
import { openSteps, SettingsHost } from './settingsHarness';
import type { ServiceId, ServiceRecord } from '../../../protocol/ui-bridge/shell.mts';

configure({ asyncUtilTimeout: 3000 });

let native: Native;
let runtime: WireRuntimePublic;

beforeEach(async () => {
  localStorage.clear();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  native = await demoNative(null);
  const get = async <T,>(p: string) => (await window.agenticComplex!.agentd.request<T>('GET', p)).body as T;
  runtime = await get<WireRuntimePublic>('/character/runtime');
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
  const RECORDS: Record<ServiceId, ServiceRecord> = { tts: OFF, tts_api: OFF, tts_openai: OFF, tts_breeze: OFF, motion: OFF, mocap: OFF, llm: OFF };
  const NONE: Record<ServiceId, RuntimeService | null> = { tts: null, tts_api: null, tts_openai: null, tts_breeze: null, motion: null, mocap: null, llm: null };
  const draw = (over: Over = {}, records = RECORDS) =>
    render(
      <Host {...over}>
        <ServicesGroup ids={['tts', 'motion', 'mocap', 'llm']} records={records} runtimes={NONE} onStart={vi.fn()} onStop={vi.fn()} onRestart={vi.fn()} disabled={false} />
      </Host>,
    );
  const modes = (name: string) => screen.queryByRole('radiogroup', { name: `${name} 连接方式` });

  it('open a card when a link lands on a row inside it', () => {
    for (const [item, name] of [['motionToken', '动作生成服务'], ['motionBackend', '动作生成服务'], ['mocapToken', '动捕服务'], ['svc_motion_url', '动作生成服务']] as const) {
      draw({ item });
      expect(modes(name), item).not.toBeNull();
      cleanup();
    }
  });
});

describe('内核 rows only troubleshooting needs', () => {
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

  it('writes the kind changed only', async () => {
    pluginsOn('personal_agent');
    native = same('card');
    render(
      <Host>
        <GeneralGroup />
      </Host>,
    );
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    await click(within(screen.getByRole('radiogroup', { name: '待批准' })).getByRole('radio', { name: '待批准：卡片与提示音' }));
    expect(save).toHaveBeenCalledWith({ n_appr: 'sound' });
  });
});

describe('系统权限 a feature that is off needs', () => {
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

  it('mark the tab once a feature that is on needs one, naming the permission and the feature', async () => {
    window.location.hash = '#/?perms=denied:screenRecording';
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    try {
      pluginsOn('screen_awareness');
      await page();
      await waitFor(() => expect(tabMark()).toBe('有需要注意的设置（屏幕录制未授予，屏幕感知需要此权限）'));
      expect(document.querySelector('[data-row="screenRecording"] [data-k="attn"]')).not.toBeNull();
      // Browser automation, still undetermined, only reads the page address: not a permission it needs.
      expect(document.querySelector('[data-row="browserAutomation"] [data-k="attn"]')).toBeNull();
    } finally {
      window.location.hash = '';
    }
  });

  it('do not call one a feature that is on only asks for missing', async () => {
    pluginsOn('harness_bridge');
    await page();
    expect(row('perms')!.textContent).not.toContain('未授予以下权限将导致对应功能不可用');
    expect(row('perms')!.textContent).not.toContain('项未授权');
  });
});
