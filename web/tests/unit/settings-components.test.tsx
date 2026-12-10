import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { ComponentInUse, WireComponents } from '../../src/bridge/components';
import { componentsBody } from '../../src/mock/components';
import type { MockRoute } from '../../src/mock/types';
import { PERMISSIONS } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { SettingsCtx, type SettingsCtxValue } from '../../src/pages/settings/ctx';
import { diagView } from '../../src/pages/settings/diag';
import { ComponentLine, ComponentsSection, useComponents, VOICE_ENGINE } from '../../src/pages/settings/groups/Components';
import type { Native } from '../../src/pages/settings/native';
import { useSettingsModel } from '../../src/pages/settings/model';

let native: Native;

function Harness({ children }: { children: ReactNode }) {
  const model = useSettingsModel({}, { native, runtime: null });
  const ctx: SettingsCtxValue = {
    model, ro: false, agentdOff: false, hl: null, demo: null, item: null, caps: window.agenticComplex!.capabilities, native, runtime: null,
    runtimeChecking: false, recheckRuntime: async () => null, models: null, diag: diagView(null), blacklist: null, scopes: [], reload: () => {},
    perms: PERMISSIONS, recheckPerms: async () => 'denied', goRow: () => {}, goPage: () => {},
  };
  return <SettingsCtx.Provider value={ctx}>{children}</SettingsCtx.Provider>;
}

/** 组件 and, as the voice card shows it, the voice engine's row, on one read. */
function Page() {
  const c = useComponents();
  const engine = c.rows.find((r) => r.id === VOICE_ENGINE);
  return (
    <>
      <ComponentsSection c={c} />
      {engine && <ComponentLine c={c} row={engine} />}
    </>
  );
}

const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const row = (title: string) => screen.getByRole('group', { name: title });
const section = () => screen.getByRole('region', { name: '组件' });

async function draw(routes: MockRoute[] = [], used?: ComponentInUse[]) {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes });
  if (used) vi.spyOn(window.agenticComplex.components, 'list').mockResolvedValue(used);
  const restart = vi.spyOn(window.agenticComplex.supervisor, 'restart');
  const request = vi.spyOn(window.agenticComplex.agentd, 'request');
  render(<Harness><Page /></Harness>);
  await settle();
  return { restart, request };
}

/** GET /components answers each body in turn, then the last one again. */
function sequence(bodies: WireComponents[]): MockRoute {
  let at = 0;
  return { method: 'GET', path: '/components', handler: () => ({ status: 200, body: bodies[Math.min(at++, bodies.length - 1)] }) };
}

const job = (state: 'downloading' | 'done', fraction: number | null) =>
  ({ id: 'voice.gsv', version: '1.1.0', op: 'install' as const, state, fraction, reason: null });

describe('settings › 服务 › 组件', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    native = await demoNative(null);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete window.agenticComplex;
  });

  it('lists the bundled, downloading, failed and revoked components of the mock', async () => {
    await draw();
    const at = new Date('2026-12-04T03:20:00Z');
    const hhmm = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
    expect(within(section()).getByText(`已更新 ${hhmm}`)).toBeTruthy();
    expect(within(section()).getByRole('button', { name: '刷新' })).toBeTruthy();

    // Bundled with no newer version: its version and size, and no control.
    expect(row('Pi 运行时').textContent).toContain('1.0.0');
    expect(row('Pi 运行时').textContent).toContain('182 MB');
    expect(within(row('Pi 运行时')).queryByRole('button')).toBeNull();
    // A newer version downloading: its progress in place of 更新.
    expect(within(row('GPT-SoVITS 引擎')).getByRole('meter', { name: 'GPT-SoVITS 引擎 下载进度' }).getAttribute('aria-valuenow')).toBe('42');
    expect(row('GPT-SoVITS 引擎').textContent).toContain('42%');
    expect(within(row('GPT-SoVITS 引擎')).queryByRole('button')).toBeNull();
    // The voice engine sits on the voice card, not in 组件.
    expect(within(section()).queryByRole('group', { name: 'GPT-SoVITS 引擎' })).toBeNull();
    // A failed install says why and can be tried again.
    expect(row('视频动捕引擎').textContent).toContain('安装失败：校验不符');
    expect(within(row('视频动捕引擎')).getByRole('button', { name: '安装视频动捕引擎' })).toBeTruthy();
    // Revoked: its reason and no install.
    expect(row('CUDA 运行时').textContent).toContain('已撤下：签名密钥已轮换');
    expect(within(row('CUDA 运行时')).queryByRole('button')).toBeNull();
  });

  it('安装 posts the entry\'s id and version', async () => {
    const { request } = await draw();
    await act(async () => void fireEvent.click(within(row('视频动捕引擎')).getByRole('button', { name: '安装视频动捕引擎' })));
    expect(request).toHaveBeenCalledWith('POST', '/components/install', { id: 'engine.mocap', version: '2.0.0' });
  });

  it('a job that reaches done restarts the backend exactly once', async () => {
    const base = componentsBody();
    const running = { ...base, jobs: [job('downloading', 0.5)] };
    const done = { ...base, jobs: [job('done', 1)], store: { installed: [{ id: 'voice.gsv', version: '1.1.0', bytes: 4096, files: 3, platform: 'macos-arm64', broken: null }] } };
    const { restart } = await draw([sequence([running, running, done])]);
    expect(restart).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(restart).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(restart).toHaveBeenCalledTimes(1);
    expect(restart).toHaveBeenCalledWith('agentd');
    // Later reads of the same done job restart nothing.
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    await act(async () => void fireEvent.click(within(section()).getByRole('button', { name: '刷新' })));
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('fetches an index that is set but was never fetched once on opening, and a fetched one not again', async () => {
    const absent = { ...componentsBody(), index: { state: 'absent' as const, reason: null, at: null, url_set: true } };
    const { request } = await draw([sequence([absent])]);
    expect(request.mock.calls.filter(([m, p]) => m === 'POST' && p === '/components/refresh')).toHaveLength(1);
    cleanup();
    const again = await draw();
    expect(again.request.mock.calls.filter(([m, p]) => m === 'POST' && p === '/components/refresh')).toHaveLength(0);
  });

  it('shows no index state or 刷新 while no index is set or published, and names a lost connection', async () => {
    const used = [{ id: 'harness.pi', version: '1.4.0', bytes: 117377619, source: 'bundle' as const }];
    for (const index of [{ state: 'failed' as const, reason: 'unpublished', at: null, url_set: true }, { state: 'absent' as const, reason: null, at: null, url_set: false }]) {
      await draw([sequence([{ store: { installed: [] }, index, available: [], jobs: [] }])], used);
      expect(within(section()).queryAllByText(/读取|未配置|无法/).filter((e) => !e.closest('[aria-label="系统负载"]'))).toEqual([]);
      expect(within(section()).queryByRole('button', { name: '刷新' })).toBeNull();
      expect(row('Pi 运行时')).toBeTruthy();
      cleanup();
    }
    await draw([sequence([{ store: { installed: [] }, index: { state: 'failed', reason: 'fetch', at: null, url_set: true }, available: [], jobs: [] }])], used);
    expect(within(section()).getByText('读取失败：无法连接')).toBeTruthy();
    expect(within(section()).getByRole('button', { name: '刷新' })).toBeTruthy();
  });

  it('names a component the shell uses that the index does not name', async () => {
    await draw([sequence([{ ...componentsBody(), available: [] }])], [{ id: 'harness.pi', version: '1.0.0', bytes: 113e6, source: 'bundle' }]);
    expect(row('Pi 运行时')).toBeTruthy();
  });

  it('a job already done when the page opens restarts nothing once the shell runs its version', async () => {
    const store = { installed: [{ id: 'voice.gsv', version: '1.1.0', bytes: 4096, files: 3, platform: 'macos-arm64', broken: null }] };
    const { restart } = await draw([sequence([{ ...componentsBody(), store, jobs: [job('done', 1)] }])],
      [{ id: 'voice.gsv', version: '1.1.0', bytes: 4096, source: 'store' }]);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(restart).not.toHaveBeenCalled();
  });

  it('a job that finished while the group was closed restarts the backend once on opening it', async () => {
    const { restart } = await draw([sequence([{ ...componentsBody(), jobs: [job('done', 1)] }])]);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(restart).toHaveBeenCalledTimes(1);
    expect(restart).toHaveBeenCalledWith('agentd');
  });

  it('a removal while another install downloads restarts only after the last job ends', async () => {
    const stored = { id: 'harness.pi', version: '1.0.0', bytes: 4096, files: 3, platform: 'macos-arm64', broken: null };
    const base = { ...componentsBody(), store: { installed: [stored] } };
    const running = { ...base, jobs: [job('downloading', 0.5)] };
    const removed: MockRoute = { method: 'POST', path: '/components/remove', handler: () => ({ status: 200, body: { ...running, store: { installed: [] } } }) };
    const used: ComponentInUse[] = [{ id: 'harness.pi', version: '1.0.0', bytes: 4096, source: 'store' }, { id: 'voice.gsv', version: '1.0.0', bytes: 4096, source: 'bundle' }];
    const done = { ...base, store: { installed: [] }, jobs: [job('done', 1)] };
    const { restart } = await draw([sequence([running, running, done]), removed], used);
    await act(async () => void fireEvent.click(within(row('Pi 运行时')).getByRole('button', { name: '移除Pi 运行时' })));
    expect(restart).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(restart).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('reads the catalog again once the restarted backend is up', async () => {
    const { restart, request } = await draw([sequence([{ ...componentsBody(), jobs: [job('done', 1)] }])]);
    const reads = () => request.mock.calls.filter(([m, p]) => m === 'GET' && p === '/components').length;
    await settle();
    expect(restart).toHaveBeenCalledTimes(1);
    expect(reads()).toBe(2);
  });

  it('a first read that fails says so on the head, with 刷新', async () => {
    await draw([{ method: 'GET', path: '/components', handler: () => ({ status: 503, body: { error: 'unavailable' } }) }]);
    expect(within(section()).getByText('读取失败')).toBeTruthy();
    expect(within(section()).getByRole('button', { name: '刷新' })).toBeTruthy();
  });

  it('移除 drops a store copy and restarts the backend once', async () => {
    const installed = { ...componentsBody(), jobs: [],
      store: { installed: [{ id: 'voice.gsv', version: '1.1.0', bytes: 4096, files: 3, platform: 'macos-arm64', broken: null }] } };
    const removed: MockRoute = { method: 'POST', path: '/components/remove', handler: () => ({ status: 200, body: { ...installed, store: { installed: [] } } }) };
    const used: ComponentInUse[] = [{ id: 'voice.gsv', version: '1.1.0', bytes: 4096, source: 'store' }];
    const { restart, request } = await draw([sequence([installed]), removed], used);
    await act(async () => void fireEvent.click(within(row('GPT-SoVITS 引擎')).getByRole('button', { name: '移除GPT-SoVITS 引擎' })));
    expect(request).toHaveBeenCalledWith('POST', '/components/remove', { id: 'voice.gsv' });
    expect(restart).toHaveBeenCalledTimes(1);
    expect(restart).toHaveBeenCalledWith('agentd');
  });
});
