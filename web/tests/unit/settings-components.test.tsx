import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { componentsBody } from '../../src/mock/components';
import type { MockRoute } from '../../src/mock/types';
import { demoNative } from '../../src/mock/settings';
import { ComponentsSection, MocapServiceLine, useComponents } from '../../src/pages/settings/groups/Components';
import type { Native } from '../../src/pages/settings/native';
import { SettingsHost } from './settingsHarness';

let native: Native;

/** 组件 and the mocap service's row, on one read. */
function Page() {
  const c = useComponents();
  return (
    <>
      <ComponentsSection c={c} />
      <MocapServiceLine c={c} />
    </>
  );
}

const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const row = (title: string) => screen.getByRole('group', { name: title });

async function draw(routes: MockRoute[] = []) {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes });
  const restart = vi.spyOn(window.agenticComplex.supervisor, 'restart');
  const request = vi.spyOn(window.agenticComplex.agentd, 'request');
  render(<SettingsHost native={native}><Page /></SettingsHost>);
  await settle();
  return { restart, request };
}

const job = (state: 'downloading', fraction: number) =>
  ({ id: 'voice.gsv', version: '1.1.0', op: 'install' as const, state, fraction, reason: null });

describe('settings › 服务 › 组件', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    native = await demoNative();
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
    await act(async () => void fireEvent.click(within(engine).getByRole('button', { name: '取消下载 GPT-SoVITS 引擎' })));
    await settle();
    expect(request).toHaveBeenCalledWith('POST', '/components/cancel', { id: 'voice.gsv' }, undefined);
    expect(screen.getByText('已取消下载 GPT-SoVITS 引擎，没有改动')).toBeTruthy();
    expect(within(engine).getByRole('button', { name: '更新 GPT-SoVITS 引擎' })).toBeTruthy();
    expect(restart).not.toHaveBeenCalled();
  });
});
