import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { ComponentInUse, WireComponents } from '../../src/bridge/components';
import { componentsBody } from '../../src/mock/components';
import type { MockRoute } from '../../src/mock/types';
import { demoNative } from '../../src/mock/settings';
import { ComponentLine, ComponentsSection, MocapServiceLine, useComponents, VOICE_ENGINE } from '../../src/pages/settings/groups/Components';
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
      {engine && <ComponentLine c={c} row={engine} />}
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
  render(<SettingsHost native={native}><Page /></SettingsHost>);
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
});
