// 设置: the outbound plate, bottom apply bar, kernel table, folded launch keys, the 开 | 关 switch.
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { demoNative, routes } from '../../src/mock/settings';
import { ApplyBar } from '../../src/pages/settings/ApplyBar';
import { runtimeView, type RuntimeView } from '../../src/pages/settings/ctx';
import type { Native } from '../../src/pages/settings/native';
import { AboutGroup } from '../../src/pages/settings/groups/About';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import { SeeGroup } from '../../src/pages/settings/groups/See';
import type { ModelInit } from '../../src/pages/settings/model';
import { searchSettings } from '../../src/pages/settings/registry';
import { SearchResults } from '../../src/pages/settings/SearchResults';
import { pluginsOn, pluginsReset } from './plugins';
import { SettingsHost } from './settingsHarness';

// Every plug-in on, so each group shows all its rows.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

async function mockGet<T>(path: string): Promise<T> {
  const r = routes.find((x) => x.method === 'GET' && x.path === path);
  const res = await r!.handler({ method: 'GET', path, params: {}, query: new URLSearchParams(), body: null });
  return res.body as T;
}
const runtimeWire = () => mockGet<WireRuntimePublic>('/character/runtime');
const runtimeSnap = async (): Promise<RuntimeView> => runtimeView(await runtimeWire());

let native: Native;
let wire: WireRuntimePublic;

function Harness({ children, init = {}, runtime = null, agentdOff = false, noRuntime = false }: { children: ReactNode; init?: ModelInit; runtime?: RuntimeView | null; agentdOff?: boolean; noRuntime?: boolean }) {
  return (
    <SettingsHost native={native} runtime={noRuntime ? null : (runtime ?? runtimeView(wire))} init={init} agentdOff={agentdOff} scopes={null} recheckPerms={async () => 'denied'}>
      {children}
    </SettingsHost>
  );
}

beforeEach(async () => {
  // A restart a test left waiting stays in localStorage.
  localStorage.clear();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  native = await demoNative(null);
  wire = await runtimeWire();
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

describe(' 观察: 外部数据流向', () => {
  const plate = () => screen.getByRole('region', { name: '外发总览' });
  // Each reading sent out now names its service in its button; the names of those readings.
  const out = () => within(plate()).queryAllByRole('button', { name: /：送到.+，前往设置$/ }).map((b) => b.getAttribute('aria-label')!.split('：')[0]!);
  const service = () => within(plate()).getByRole('button', { name: /^模型服务：/ }).getAttribute('aria-label');

  it('lists the readings that leave, the role kernel they go to and the redaction state', () => {
    render(
      <Harness>
        <SeeGroup />
      </Harness>,
    );
    expect(plate().textContent).toMatch(/^外部数据流向/);
    expect(out()).toEqual(expect.arrayContaining(['截图', '窗口标题和文字（焦点内容）', '网页正文']));
    expect(service()).toBe('模型服务：Codex，前往设置');
    expect(within(plate()).getByRole('button', { name: '发送前脱敏敏感信息：开启，前往设置' })).toBeTruthy();
  });

  // observation_interpret sends the collected text to the role kernel.
  it('lists window text as going out when its switch and 屏幕感知 are on', () => {
    render(
      <Harness init={{ draft: { wintext: true } }}>
        <SeeGroup />
      </Harness>,
    );
    expect(out()).toContain('窗口标题和文字（焦点内容）');
  });

  it('leaves a reading out when its switch or the plug-in owning it is off', () => {
    render(
      <Harness init={{ draft: { wintext: false, typing: true } }}>
        <SeeGroup />
      </Harness>,
    );
    expect(out().some((t) => t.startsWith('窗口标题和文字'))).toBe(false);
    expect(out()).toContain('输入中的文字');
    cleanup();
    pluginsOn(...PLUGINS.map((p) => p.id).filter((id) => id !== 'screen_awareness'));
    render(
      <Harness init={{ draft: { wintext: true, shot: true } }}>
        <SeeGroup />
      </Harness>,
    );
    expect(out().some((t) => t.startsWith('窗口标题和文字'))).toBe(false);
    expect(out()).toContain('截图');
  });

  it('sends agent sessions only while their plug-in runs, and the node opens that switch', async () => {
    const goRow = vi.fn();
    pluginsOn(...PLUGINS.map((p) => p.id).filter((id) => id !== 'coding_sessions'));
    render(
      <SettingsHost native={native} runtime={runtimeView(wire)} init={{ draft: { agent_sessions: true } }}>
        <SeeGroup />
      </SettingsHost>,
    );
    expect(out()).not.toContain('智能体会话记录');
    cleanup();
    pluginsOn();
    render(
      <SettingsHost native={native} runtime={runtimeView(wire)} init={{ draft: { agent_sessions: true } }} goRow={goRow}>
        <SeeGroup />
      </SettingsHost>,
    );
    expect(out()).toContain('智能体会话记录');
    await act(async () => fireEvent.click(within(plate()).getByRole('button', { name: /^智能体会话记录：/ })));
    expect(goRow).toHaveBeenCalledWith('plugins.coding_sessions');
  });

  // privacy.py saved_consent: at focused only the focused element's text leaves, at window the whole window's.
  it('names the screen context level on window text', () => {
    render(
      <Harness init={{ draft: { wintext: true, grain: 'focused' } }}>
        <SeeGroup />
      </Harness>,
    );
    expect(out()).toContain('窗口标题和文字（焦点内容）');
    cleanup();
    render(
      <Harness init={{ draft: { wintext: true, grain: 'window' } }}>
        <SeeGroup />
      </Harness>,
    );
    expect(out()).toContain('窗口标题和文字（窗口摘要）');
  });

  it('leaves window text out at the status level, where agentd sends no window text', () => {
    render(
      <Harness init={{ draft: { wintext: true, observe: true, grain: 'status' } }}>
        <SeeGroup />
      </Harness>,
    );
    expect(out().some((t) => t.startsWith('窗口标题和文字'))).toBe(false);
  });

  it('says Pi on a local service without a key keeps the model service on this computer', () => {
    render(
      <Harness init={{ draft: { wintext: true, observe: true, kernel: 'pi', acct: 'local_no_auth' } }}>
        <SeeGroup />
      </Harness>,
    );
    expect(service()).toMatch(/^模型服务：Pi │ .+ │ 本机，不外发，前往设置$/);
  });

  it('names the role kernel as the model service, and the kernel in general when it was not read', () => {
    render(
      <Harness>
        <SeeGroup />
      </Harness>,
    );
    expect(service()).toBe('模型服务：Codex，前往设置');
    cleanup();
    render(
      <Harness noRuntime>
        <SeeGroup />
      </Harness>,
    );
    expect(service()).toBe('模型服务：内核，前往设置');
  });

  // Boolean rows use the game's 开 | 关 switch: one control, a click flips it.
  it('uses one 开 | 关 switch for boolean settings', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    render(
      <Harness>
        <SeeGroup />
      </Harness>,
    );
    const sw = screen.getByRole('switch', { name: '记录键鼠交互频次' });
    // The shared Switch draws its two words from data-t, so they stay out of the accessible name.
    expect([...sw.querySelectorAll('[data-t]')].map((e) => e.getAttribute('data-t'))).toEqual(['开', '关']);
    expect(sw.getAttribute('aria-checked')).toBe('true');
    await act(async () => fireEvent.click(sw));
    expect(save).toHaveBeenCalledWith({ keys: false });
  });
});

describe(' bottom apply bar', () => {
  it('draws no bar without drafts, a pending restart or the backend gone', () => {
    render(
      <Harness>
        <ApplyBar />
      </Harness>,
    );
    expect(screen.queryByRole('region')).toBeNull();
  });

  it('counts drafts and reverts them', async () => {
    render(
      <Harness init={{ draft: { maxCost: 2, kernel: 'pi' } }}>
        <ApplyBar />
      </Harness>,
    );
    const bar = screen.getByRole('region', { name: '未应用的改动' });
    expect(bar.textContent).toContain('未应用 2 项');
    await act(async () => fireEvent.click(within(bar).getByRole('button', { name: '撤销' })));
    expect(screen.queryByRole('region', { name: '未应用的改动' })).toBeNull();
  });

  it('applies every draft in one agentd write', async () => {
    const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
    render(
      <Harness init={{ draft: { maxCost: 2, kernel: 'pi' } }}>
        <ApplyBar />
      </Harness>,
    );
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '应用' })));
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('PUT', '/character/runtime', expect.objectContaining({ max_budget_usd: 2, backend: 'pi' }));
    expect(screen.getByTestId('toast').textContent).toBe('已应用 2 项');
  });

  it('cannot apply while the backend is off, even from a group that stays writable', () => {
    render(
      <Harness init={{ draft: { maxCost: 2 } }} agentdOff>
        <ApplyBar />
      </Harness>,
    );
    expect(screen.getByRole('button', { name: '应用' }).getAttribute('aria-disabled')).toBe('true');
  });

  it('offers a backend restart for saved changes that wait for it', () => {
    render(
      <Harness init={{ pending: ['web'] }}>
        <ApplyBar />
      </Harness>,
    );
    const bar = screen.getByRole('region', { name: '未应用的改动' });
    expect(bar.textContent).toContain('1 项在后台服务重启后生效');
    expect(within(bar).getByRole('button', { name: '立即重启后台服务' })).toBeTruthy();
  });
});

describe(' 角色内核', () => {
  it('picks the kernel in a single-select table', async () => {
    const runtime = await runtimeSnap();
    render(
      <Harness runtime={runtime}>
        <KernelGroup />
      </Harness>,
    );
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '更换内核' })));
    const grid = screen.getByRole('grid', { name: '内核' });
    const heads = within(grid)
      .getAllByRole('columnheader')
      .map((h) => h.textContent);
    expect(heads).toEqual(['', '内核', '版本', '来源', '登录', '状态']);
    expect(within(grid).getAllByRole('radio').length).toBe(runtime.runtimes.length);
  });

  it('shows the recovery chain for a picked kernel that is not ready', async () => {
    const snap = await runtimeSnap();
    const runtime = { ...snap, runtimes: snap.runtimes.map((r) => (r.id === 'pi' ? { ...r, available: false, reason: 'runtime_missing' } : r)) };
    const { container } = render(
      <Harness runtime={runtime} init={{ draft: { kernel: 'pi' } }}>
        <KernelGroup />
      </Harness>,
    );
    const chains = Array.from(container.querySelectorAll('[data-stub="KernelChain"]'), (c) => c.getAttribute('aria-label'));
    expect(chains).toEqual(['Pi 就绪状态']);
  });
});

describe(' 关于 › 排障', () => {
  it('sends the user to the config file', async () => {
    const action = vi.spyOn(window.agenticComplex!.app, 'action');
    render(
      <Harness>
        <AboutGroup />
      </Harness>,
    );
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '打开配置文件' })));
    expect(action).toHaveBeenCalledWith('open_config');
  });
});

describe(' 搜索', () => {
  it('lists the matching rows', () => {
    render(<SearchResults q="外发" results={searchSettings('外发')} onPick={() => {}} />);
    expect(screen.getByRole('button', { name: /^外部数据流向/ })).toBeTruthy();
  });
});
