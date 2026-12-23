import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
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

async function draw() {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  const install = vi.spyOn(window.agenticComplex.components, 'install');
  render(<SettingsHost native={native}><Page /></SettingsHost>);
  await settle();
  return { install };
}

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
    const { install } = await draw();
    const ask = async () => {
      await act(async () => void fireEvent.click(within(row('动捕组件')).getByRole('button', { name: '安装动捕组件' })));
      return screen.getByRole('dialog', { name: '安装动捕组件？' });
    };
    const first = await ask();
    expect(first.textContent).toContain('227 MB');
    expect(first.textContent).toContain('504 MB');
    expect(first.textContent).toContain('非商业');
    await act(async () => void fireEvent.click(within(first).getByRole('button', { name: '取消' })));
    expect(install).not.toHaveBeenCalled();
    await act(async () => void fireEvent.click(within(await ask()).getByRole('button', { name: '下载并安装' })));
    expect(install.mock.calls).toEqual([['service.mocap', {}]]);
  });

  it('更新 shows the shell\'s download with 取消, which says so and offers 更新 again', async () => {
    await draw();
    const table = row('牌桌素材');
    await act(async () => void fireEvent.click(within(table).getByRole('button', { name: '更新牌桌素材' })));
    await settle();
    await act(async () => void fireEvent.click(within(table).getByRole('button', { name: '取消下载牌桌素材' })));
    await settle();
    expect(screen.getByText('已取消下载牌桌素材，没有改动')).toBeTruthy();
    expect(within(table).getByRole('button', { name: '更新牌桌素材' })).toBeTruthy();
  });
});
