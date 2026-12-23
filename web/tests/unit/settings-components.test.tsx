import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import i18n from '../../src/i18n';
import type { ComponentInUse, WireComponents } from '../../src/bridge/components';
import { componentsBody } from '../../src/mock/components';
import type { MockRoute } from '../../src/mock/types';
import { demoNative } from '../../src/mock/settings';
import { ComponentLine, ComponentsSection, MocapServiceLine, useComponents, VOICE_ENGINE } from '../../src/pages/settings/groups/Components';
import { diagView } from '../../src/pages/settings/diag';
import type { Native } from '../../src/pages/settings/native';
import { SettingsHost } from './settingsHarness';

let native: Native;

/** 组件 and, as the voice card shows it, the voice engine's row, on one read. */
function Page() {
  const c = useComponents();
  const engine = c.rows.find((r) => r.id === VOICE_ENGINE);
  return (
    <>
      <ComponentsSection c={c} />
      {engine && <ComponentLine c={c} row={engine} info={i18n.t('settingsGroups:services.engineInfo')} />}
      <MocapServiceLine c={c} />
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
  const host = (agentdStartedAt: number | null) => (
    <SettingsHost native={native} recheckPerms={async () => 'denied'} diag={{ ...diagView(null), agentdStartedAt }}><Page /></SettingsHost>
  );
  const { rerender } = render(host(null));
  await settle();
  /** A newer agentd's start time arrives, as the diag stream says it. */
  const started = async (at: number) => {
    rerender(host(at));
    await settle();
  };
  return { restart, request, started };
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

  it('names a component the app knows in the page language, over the index\'s Chinese title', async () => {
    try {
      await act(() => i18n.changeLanguage('en'));
      await draw();
      expect(screen.getAllByRole('group', { name: 'GPT-SoVITS Engine' }).length).toBeGreaterThan(0);
      expect(screen.queryByRole('group', { name: 'GPT-SoVITS 引擎' })).toBeNull();
    } finally {
      await act(() => i18n.changeLanguage('zh-Hans'));
    }
  });

  it('安装动捕组件 downloads only after its size, place and licence were shown and agreed to', async () => {
    const { request } = await draw();
    const installs = () => request.mock.calls.filter(([, path]) => path === '/components/install').map(([, , body]) => body);
    const ask = async () => {
      await act(async () => void fireEvent.click(within(row('动捕组件')).getByRole('button', { name: '安装动捕组件' })));
      return screen.getByRole('dialog', { name: '安装动捕组件？' });
    };
    const first = await ask();
    expect(first.textContent).toContain('227 MB');
    expect(first.textContent).toContain('504 MB');
    expect(first.textContent).toContain('非商业');
    await act(async () => void fireEvent.click(within(first).getByRole('button', { name: '取消' })));
    expect(installs()).toEqual([]);
    await act(async () => void fireEvent.click(within(await ask()).getByRole('button', { name: '下载并安装' })));
    expect(installs()).toEqual([{ id: 'service.mocap', version: '1.0' }]);
  });

  it('安装 posts the entry\'s id and version', async () => {
    const { request } = await draw();
    await act(async () => void fireEvent.click(within(row('Video Mocap Engine')).getByRole('button', { name: '安装Video Mocap Engine' })));
    expect(request).toHaveBeenCalledWith('POST', '/components/install', { id: 'engine.mocap', version: '2.0.0' }, undefined);
  });

  it('取消 stops a running install, says so, and offers 更新 again without a restart', async () => {
    const running = { ...componentsBody(), jobs: [job('downloading', 0.42)] };
    const stopped = { ...componentsBody(), jobs: [] };
    let jobs = running;
    const { restart, request } = await draw([
      { method: 'GET', path: '/components', handler: () => ({ status: 200, body: jobs }) },
      { method: 'POST', path: '/components/cancel', handler: () => ({ status: 200, body: (jobs = stopped) }) },
    ]);
    const engine = row('GPT-SoVITS 引擎');
    await act(async () => void fireEvent.click(within(engine).getByRole('button', { name: '取消下载GPT-SoVITS 引擎' })));
    await settle();
    expect(request).toHaveBeenCalledWith('POST', '/components/cancel', { id: 'voice.gsv' }, undefined);
    expect(screen.getByText('已取消下载GPT-SoVITS 引擎，没有改动')).toBeTruthy();
    expect(within(engine).getByRole('button', { name: '更新GPT-SoVITS 引擎' })).toBeTruthy();
    expect(restart).not.toHaveBeenCalled();
  });

  it('取消 pressed as the install ends reads how it ended, and says no failure', async () => {
    const running = { ...componentsBody(), jobs: [job('downloading', 0.99)] };
    let jobs = running;
    await draw([
      { method: 'GET', path: '/components', handler: () => ({ status: 200, body: jobs }) },
      { method: 'POST', path: '/components/cancel', handler: () => { jobs = { ...running, jobs: [job('done', null)] }; return { status: 404, body: { error: 'not_running' } }; } },
    ]);
    const engine = row('GPT-SoVITS 引擎');
    await act(async () => void fireEvent.click(within(engine).getByRole('button', { name: '取消下载GPT-SoVITS 引擎' })));
    await settle();
    expect(screen.queryByText(/未能取消下载/)).toBeNull();
    expect(within(engine).queryByRole('button', { name: '取消下载GPT-SoVITS 引擎' })).toBeNull();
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

  it('a job already done when the page opens restarts nothing once the shell runs its version', async () => {
    const store = { installed: [{ id: 'voice.gsv', version: '1.1.0', bytes: 4096, files: 3, platform: 'macos-arm64', broken: null }] };
    const { restart } = await draw([sequence([{ ...componentsBody(), store, jobs: [job('done', 1)] }])],
      [{ id: 'voice.gsv', version: '1.1.0', bytes: 4096, source: 'store' }]);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(restart).not.toHaveBeenCalled();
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

  it('reads the catalog again once a newer backend starts, when the read right after the restart failed', async () => {
    let at = 0;
    const done = { ...componentsBody(), jobs: [job('done', 1)] };
    const fresh = { ...componentsBody(), jobs: [] };
    // The old backend halts before the new one is up: the read in between fails.
    const reads: MockRoute = { method: 'GET', path: '/components', handler: () => (at++ === 1 ? { status: 503, body: { error: 'unavailable' } } : { status: 200, body: at === 1 ? done : fresh }) };
    const { restart, started } = await draw([reads]);
    await settle();
    expect(restart).toHaveBeenCalledTimes(1);
    expect(within(section()).getByText('读取失败')).toBeTruthy();
    await started(Date.now());
    expect(within(section()).queryByText('读取失败')).toBeNull();
  });

  it('says the backend restarts after an install, as 重启后台服务 does', async () => {
    await draw([sequence([{ ...componentsBody(), jobs: [job('done', 1)] }])]);
    await settle();
    expect(screen.getByTestId('toast').textContent).toBe(i18n.t('settings:model.restarting'));
  });

  it('a failed install says neither an exception\'s class nor a reason it does not know, and keeps them under ⓘ', async () => {
    const failed = (reason: string) => ({ ...componentsBody(), jobs: [{ ...job('done', 1), id: 'engine.mocap', version: '2.0.0', state: 'failed' as const, reason }] });
    await draw([sequence([failed('error:PermissionError')])]);
    const note = () => within(row('Video Mocap Engine')).getByText(/^安装失败/);
    expect(note().textContent).not.toContain('PermissionError');
    expect(note().textContent).toContain(i18n.t('settingsGroups:components.jobReason.error'));
    expect(document.body.innerHTML).toContain(i18n.t('settingsGroups:components.reasonInfo', { detail: 'PermissionError' }));
    cleanup();
    await draw([sequence([failed('quota:42')])]);
    expect(note().textContent).toBe(i18n.t('settingsGroups:components.installFailed', { reason: i18n.t('settingsGroups:components.reasonUnknown') }));
    expect(document.body.innerHTML).toContain(i18n.t('settingsGroups:components.reasonInfo', { detail: 'quota:42' }));
  });

  it('the voice engine\'s ⓘ keeps its own note and, after a failed install, the error type the row points to', async () => {
    await draw([sequence([{ ...componentsBody(), jobs: [{ ...job('done', 1), state: 'failed' as const, reason: 'error:PermissionError' }] }])]);
    const engine = row('GPT-SoVITS 引擎');
    expect(within(engine).getByText(/^安装失败/).textContent).toContain(i18n.t('settingsGroups:components.jobReason.error'));
    const tip = within(engine).getByRole('tooltip', { hidden: true }).textContent;
    expect(tip).toContain(i18n.t('settingsGroups:services.engineInfo'));
    expect(tip).toContain(i18n.t('settingsGroups:components.reasonInfo', { detail: 'PermissionError' }));
  });

  it('移除 drops a store copy and restarts the backend once', async () => {
    const installed = { ...componentsBody(), jobs: [],
      store: { installed: [{ id: 'voice.gsv', version: '1.1.0', bytes: 4096, files: 3, platform: 'macos-arm64', broken: null }] } };
    const removed: MockRoute = { method: 'POST', path: '/components/remove', handler: () => ({ status: 200, body: { ...installed, store: { installed: [] } } }) };
    const used: ComponentInUse[] = [{ id: 'voice.gsv', version: '1.1.0', bytes: 4096, source: 'store' }];
    const { restart, request } = await draw([sequence([installed]), removed], used);
    await act(async () => void fireEvent.click(within(row('GPT-SoVITS 引擎')).getByRole('button', { name: '移除GPT-SoVITS 引擎' })));
    expect(request).toHaveBeenCalledWith('POST', '/components/remove', { id: 'voice.gsv' }, undefined);
    expect(restart).toHaveBeenCalledTimes(1);
    expect(restart).toHaveBeenCalledWith('agentd');
  });
});
