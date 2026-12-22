import { useMemo, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { PERMISSIONS, WIRE_DIAG_BUDGET, WIRE_DIAG_CONNECTIONS, WIRE_DIAG_GATE, WIRE_DIAG_HOOKS } from '../../src/mock/fixtures';
import { DIAG_STATE } from '../../src/mock/diag';
import { demoNative } from '../../src/mock/settings';
import { ApplyBar } from '../../src/pages/settings/ApplyBar';
import { runtimeView, SettingsCtx } from '../../src/pages/settings/ctx';
import { diagView } from '../../src/pages/settings/diag';
import { ResetRow } from '../../src/pages/settings/groups/Data';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import { PiSections } from '../../src/pages/settings/groups/Model';
import { FeatureList } from '../../src/pages/features/List';
import { SeeGroup } from '../../src/pages/settings/groups/See';
import type { ModelInit } from '../../src/pages/settings/model';
import type { Native } from '../../src/pages/settings/native';
import { usePerms } from '../../src/pages/settings/perms';
import type { WireDiagSlice, WireModelSettings } from '../../src/pages/settings/wire';
import { pluginsOn, pluginsReset } from './plugins';
import { InFeatures, SettingsHost } from './settingsHarness';

// Every plug-in on, so each group shows all its rows.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

type Loaded = { native: Native; runtime: WireRuntimePublic; models: WireModelSettings | null; diag: WireDiagSlice };

const DIAG: WireDiagSlice = { gate: WIRE_DIAG_GATE, budget: WIRE_DIAG_BUDGET, hooks: WIRE_DIAG_HOOKS, connections: WIRE_DIAG_CONNECTIONS, mouth_voice: DIAG_STATE.mouth_voice };

async function load(): Promise<Loaded> {
  const get = async <T,>(p: string) => (await window.agenticComplex!.agentd.request<T>('GET', p)).body as T;
  return {
    native: await demoNative(null),
    runtime: await get<WireRuntimePublic>('/character/runtime'),
    models: await get<WireModelSettings>('/model/settings'),
    diag: DIAG,
  };
}

type Opts = { init?: ModelInit; agentdOff?: boolean; goRow?: (id: string) => void };

function Harness({ d, o = {}, children }: { d: Loaded; o?: Opts; children: ReactNode }) {
  const diag = useMemo(() => diagView(d.diag), [d.diag]);
  return (
    <SettingsHost native={d.native} runtime={runtimeView(d.runtime)} models={d.models} diag={diag} agentdStartedAt={diag.agentdStartedAt} init={o.init} agentdOff={o.agentdOff} goRow={o.goRow}>
      {children}
    </SettingsHost>
  );
}

let d: Loaded;
let request: MockInstance<AgenticComplexBridge['agentd']['request']>;
beforeEach(async () => {
  localStorage.clear();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  d = await load();
  request = vi.spyOn(window.agenticComplex.agentd, 'request');
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

const click = (el: Element) => act(async () => void fireEvent.click(el));
const sent = (method: string, path: string) => request.mock.calls.filter((c) => c[0] === method && c[1] === path).map((c) => c[2]);

describe('ChatGPT accounts', () => {
  const gpt: WireModelSettings['chatgpt'] = {
    active: 'p1',
    pending: false,
    error: null,
    profiles: [
      { id: 'p1', email: 'lin@example.com', connected: true, sharing: true },
      { id: 'p2', email: 'work@example.com', connected: true, sharing: false },
      { id: 'p3', email: '', connected: false, sharing: false },
    ],
  };

  it('lists every saved account and selects, reconnects or logs out a given one', async () => {
    const models = { ...d.models!, provider: 'chatgpt' as const, chatgpt: gpt };
    render(<Harness d={{ ...d, models }}><PiSections /></Harness>);
    const list = screen.getByRole('list', { name: 'ChatGPT 账号' });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((i) => i.textContent)).toEqual([expect.stringContaining('lin@example.com'), expect.stringContaining('work@example.com'), expect.stringContaining('连接 3')]);
    expect(items[0]!.textContent).toContain('使用中');
    await click(within(items[1]!).getByRole('button', { name: '使用' }));
    expect(sent('POST', '/model/chatgpt/select')).toEqual([{ profile_id: 'p2' }]);
    await click(within(items[2]!).getByRole('button', { name: '重新连接' }));
    expect(sent('POST', '/model/chatgpt/start')).toEqual([{ profile_id: 'p3' }]);
    await click(within(items[1]!).getByRole('button', { name: '退出' }));
    expect(sent('POST', '/model/chatgpt/logout')).toEqual([{ profile_id: 'p2' }]);
  });

  it('does not say an account that was logged out is in use', () => {
    const out = { ...gpt, profiles: gpt.profiles.map((p) => (p.id === 'p1' ? { ...p, connected: false } : p)) };
    render(<Harness d={{ ...d, models: { ...d.models!, provider: 'chatgpt' as const, chatgpt: out } }}><PiSections /></Harness>);
    expect(document.querySelector('[data-row="chatgpt"]')!.textContent).not.toMatch(/使用中|当前使用/);
  });
});

describe('kernel readiness reasons', () => {
  const unready = (backend: string, error: string): WireRuntimePublic => ({ ...d.runtime, backend: backend as WireRuntimePublic['backend'], ready: false, error });

  it('names a missing API key and links to the row that fixes it', async () => {
    const goRow = vi.fn();
    render(<Harness d={{ ...d, runtime: { ...unready('codex', 'missing_provider_api_key'), auth_source: 'api_key' } }} o={{ goRow }}><KernelGroup /></Harness>);
    expect(screen.getByText('未就绪：尚未保存该服务的 API Key')).toBeTruthy();
    await click(screen.getByRole('button', { name: '填写 API Key' }));
    expect(goRow).toHaveBeenCalledWith('apikey');
    expect(screen.queryByRole('button', { name: '复制诊断信息' })).toBeNull();
  });

  it('offers 复制诊断信息 beside an unknown reason, through the app action', async () => {
    const action = vi.spyOn(window.agenticComplex!.app, 'action');
    render(<Harness d={{ ...d, runtime: unready('codex', 'brand_new_reason') }}><KernelGroup /></Harness>);
    await click(within(document.querySelector('[data-row="kcur"]') as HTMLElement).getByRole('button', { name: '复制诊断信息' }));
    expect(action).toHaveBeenCalledWith('copy_diagnostics');
  });

  it('an unknown code reads as a plain sentence; the code stays off screen', () => {
    render(<Harness d={{ ...d, runtime: unready('codex', 'brand_new_reason') }}><KernelGroup /></Harness>);
    expect(screen.getByText('未就绪：AI 引擎暂不可用，原因未知。请点「重新检测」；仍不行请在「设置 › 关于」复制诊断信息')).toBeTruthy();
    expect(document.body.textContent).not.toContain('brand_new_reason');
  });
});

describe('restart notice', () => {
  it('keeps the notice after the shell took the restart, until a newer agentd is seen', async () => {
    const view = render(<Harness d={d} o={{ init: { pending: ['mute'] } }}><ApplyBar /></Harness>);
    await click(screen.getByRole('button', { name: '立即重启后台服务' }));
    expect(screen.getByRole('region', { name: '未应用的改动' }).textContent).toContain('1 项在后台服务重启后生效');
    const later = { ...DIAG, connections: { ...WIRE_DIAG_CONNECTIONS, agentd: { ...WIRE_DIAG_CONNECTIONS.agentd, started_at: '2099-01-01T00:00:00Z' } } };
    view.rerender(<Harness d={{ ...d, diag: later }} o={{ init: { pending: ['mute'] } }}><ApplyBar /></Harness>);
    expect(screen.queryByText(/后台服务重启后生效/)).toBeNull();
  });

  it('reports a failed restart and keeps the notice', async () => {
    vi.spyOn(window.agenticComplex!.supervisor, 'restart').mockRejectedValue({ code: 'not_implemented' });
    render(<Harness d={d} o={{ init: { pending: ['mute'] } }}><ApplyBar /></Harness>);
    await click(screen.getByRole('button', { name: '立即重启后台服务' }));
    expect(screen.getByTestId('toast').textContent).toBe('未能重启后台服务：桌面端无响应');
    expect(screen.getByRole('button', { name: '立即重启后台服务' }).getAttribute('aria-busy')).not.toBe('true');
    expect(screen.getByRole('region', { name: '未应用的改动' }).textContent).toContain('1 项在后台服务重启后生效');
  });
});

describe('恢复默认 wording', () => {
  it('names the switches the reset turns on', async () => {
    const off = { ...d, native: { ...d.native, saved: { ...d.native.saved, keys: false } } };
    render(<Harness d={off}><ResetRow /></Harness>);
    await click(screen.getByRole('button', { name: '恢复默认' }));
    const text = screen.getByRole('dialog').textContent ?? '';
    expect(text).toContain('将开启：记录键鼠交互频次');
    expect(text).not.toContain('读取类的开关都会关掉');
  });
});

describe('permission rows', () => {
  // 系统权限 is one summary line and a fold of the rows, which opens by itself while one is missing.
  const openPerms = async () => expect(screen.getByRole('button', { name: /^各项权限/ }).getAttribute('aria-expanded')).toBe('true');

  it('a failed reading shows 未读到', async () => {
    vi.spyOn(window.agenticComplex!.permissions, 'status').mockRejectedValue({ code: 'failed' });
    const { result } = renderHook(() => usePerms(window.agenticComplex!));
    await waitFor(() => expect(result.current.perms.every((p) => p.state === 'unread')).toBe(true));
  });

  it('asks the system for a permission that was never asked', async () => {
    const ask = vi.spyOn(window.agenticComplex!.permissions, 'request').mockResolvedValue('granted');
    const perms = PERMISSIONS.map((p) => (p.kind === 'microphone' ? { ...p, state: 'notDetermined' as const } : p));
    render(<Harness d={d}><SettingsCtx.Consumer>{(c) => <SettingsCtx.Provider value={{ ...c!, perms }}><SeeGroup /></SettingsCtx.Provider>}</SettingsCtx.Consumer></Harness>);
    await openPerms();
    await click(within(document.querySelector('[data-row="microphone"]') as HTMLElement).getByRole('button', { name: '请求授权' }));
    expect(ask).toHaveBeenCalledWith('microphone');
  });

  it('offers no 请求授权 for notifications on Windows, where no system prompt exists, and keeps 打开系统设置', async () => {
    const perms = PERMISSIONS.map((p) => (p.kind === 'notifications' ? { ...p, state: 'notDetermined' as const } : p));
    const row = () => within(document.querySelector('[data-row="notifications"]') as HTMLElement);
    const group = <Harness d={d}><SettingsCtx.Consumer>{(c) => <SettingsCtx.Provider value={{ ...c!, perms }}><SeeGroup /></SettingsCtx.Provider>}</SettingsCtx.Consumer></Harness>;
    render(group);
    await openPerms();
    expect(row().getByRole('button', { name: '请求授权' })).toBeTruthy();
    cleanup();
    window.agenticComplex = { ...window.agenticComplex!, platform: 'windows' };
    render(group);
    await openPerms();
    expect(row().queryByRole('button', { name: '请求授权' })).toBeNull();
    await click(row().getByRole('button', { name: '打开系统设置' }));
    expect(screen.getByTestId('toast').textContent).toMatch(/^已打开系统「设置」 › /);
  });

  it('opens system settings when 允许 brings up no prompt, and keeps 去系统设置', async () => {
    vi.spyOn(window.agenticComplex!.permissions, 'request').mockResolvedValue('notDetermined');
    const open = vi.spyOn(window.agenticComplex!.permissions, 'openSettings');
    const perms = [
      ...PERMISSIONS.map((p) => (p.kind === 'microphone' ? { ...p, state: 'notDetermined' as const } : p)),
      { kind: 'inputMonitoring' as const, label: '输入监控', purpose: '用于按住语音输入全局快捷键', features: ['按住说话'], state: 'notDetermined' as const },
    ];
    render(<Harness d={d}><SettingsCtx.Consumer>{(c) => <SettingsCtx.Provider value={{ ...c!, perms }}><SeeGroup /></SettingsCtx.Provider>}</SettingsCtx.Consumer></Harness>);
    await openPerms();
    const mic = within(document.querySelector('[data-row="microphone"]') as HTMLElement);
    expect(within(document.querySelector('[data-row="inputMonitoring"]') as HTMLElement).getByRole('button', { name: '打开系统设置' })).toBeTruthy();
    await click(mic.getByRole('button', { name: '请求授权' }));
    expect(open).toHaveBeenCalledWith('microphone');
    expect(mic.getByRole('button', { name: '打开系统设置' })).toBeTruthy();
    expect(screen.getByTestId('toast').textContent).toBe('已打开「系统设置」 › 麦克风与语音识别 │ 完成授权后请返回点击「重新检测」');
  });

  it('the 操作电脑 band switch in 能做 can be turned on in the native main window, and there is no second switch for it', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    render(<InFeatures><Harness d={d}><FeatureList /></Harness></InFeatures>);
    const band = (await screen.findByRole('switch', { name: '电脑操作' })).closest('[data-row="plugins.computer_use"]') as HTMLElement;
    expect(screen.getAllByRole('switch', { name: '电脑操作' })).toEqual([within(band).getByRole('switch', { name: '电脑操作' })]);
    expect(band.textContent).not.toContain('不支持');
    await click(within(band).getByRole('switch', { name: '电脑操作' }));
    expect(save).toHaveBeenCalledWith({ 'plugins.computer_use': true });
  });
});
