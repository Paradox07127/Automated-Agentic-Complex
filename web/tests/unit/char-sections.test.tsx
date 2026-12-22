import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { demoNative } from '../../src/mock/settings';
import { SettingRows } from '../../src/pages/character/SettingRows';
import type { CharTab } from '../../src/pages/character/sections';
import type { Native } from '../../src/pages/settings/native';
import { isDisabled } from './dom';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

const draw = (n: Native, tab: CharTab, over: Partial<Parameters<typeof SettingRows>[0]> = {}) =>
  render(<SettingRows n={n} tab={tab} set={vi.fn()} setMany={vi.fn(async () => true)} pending={new Set()} offline={false} toast={vi.fn()} {...over} />);

describe('SettingRows', () => {
  it('takes a typed angle for each axis of the direction ball, kept in range, with the other axis as it is', async () => {
    const n = await demoNative(null);
    const setMany = vi.fn(async () => true);
    draw({ ...n, saved: { ...n.saved, 'rnd.lightPitch': 10 } }, 'render', { setMany });
    const light = within(document.getElementById('set-rnd.lightYaw')!);
    fireEvent.click(light.getByRole('button', { name: '水平：0°，点击输入' }));
    const yaw = screen.getByRole('spinbutton', { name: '水平（-180–180）' });
    fireEvent.change(yaw, { target: { value: '37.5' } });
    fireEvent.keyDown(yaw, { key: 'Enter' });
    expect(setMany).toHaveBeenLastCalledWith({ 'rnd.lightYaw': 37.5, 'rnd.lightPitch': 10 }, '主光方向');
    fireEvent.click(light.getByRole('button', { name: '俯仰：10°，点击输入' }));
    const pitch = screen.getByRole('spinbutton', { name: '俯仰（-60–60）' });
    fireEvent.change(pitch, { target: { value: '75' } });
    fireEvent.blur(pitch);
    expect(setMany).toHaveBeenLastCalledWith({ 'rnd.lightYaw': 37.5, 'rnd.lightPitch': 60 }, '主光方向');
    fireEvent.click(light.getByRole('button', { name: '俯仰：60°，点击输入' }));
    fireEvent.change(screen.getByRole('spinbutton', { name: '俯仰（-60–60）' }), { target: { value: '5' } });
    fireEvent.keyDown(screen.getByRole('spinbutton', { name: '俯仰（-60–60）' }), { key: 'Escape' });
    expect(setMany).toHaveBeenCalledTimes(2);
  });

  it('says what 角色自阴影 does under its name, as its neighbours in the render rows do', async () => {
    draw(await demoNative(null), 'render');
    expect(document.getElementById('set-rnd.selfShadow')!.textContent).toContain('身上投下阴影');
  });

  it('disables imported physics and cloth controls when their prerequisites are off', async () => {
    const n = await demoNative(null);
    for (const [physics, imported] of [[true, true], [false, true], [true, false]] as const) {
      draw({ ...n, saved: { ...n.saved, 'beh.physics': physics, 'beh.importedPhysics': imported } }, 'behavior');
      expect(isDisabled(document.getElementById('set-beh.importedPhysics')!)).toBe(!physics);
      expect(isDisabled(document.getElementById('set-beh.clothLightness')!)).toBe(!physics || !imported);
      cleanup();
    }
  });

  it('disables the walking sounds\' volume and floor while they are off', async () => {
    const n = await demoNative(null);
    for (const on of [true, false]) {
      draw({ ...n, saved: { ...n.saved, 'beh.steps': on } }, 'behavior');
      for (const id of ['beh.stepsVolume', 'beh.stepsGround']) expect(isDisabled(document.getElementById(`set-${id}`)!)).toBe(!on);
      cleanup();
    }
  });

  it('draws slider rows in their format and sends the value a slider rests at, once', async () => {
    const n = await demoNative(null);
    const set = vi.fn(async () => true);
    vi.useFakeTimers();
    try {
      render(<SettingRows n={n} tab="render" set={set} setMany={vi.fn(async () => true)} pending={new Set()} offline={false} toast={vi.fn()} />);
      const zoom = screen.getByRole('slider', { name: '镜头缩放' }) as HTMLInputElement;
      for (const v of ['150', '200', '250']) fireEvent.change(zoom, { target: { value: v } });
      vi.advanceTimersByTime(200);
      expect(set).not.toHaveBeenCalled();
      expect(zoom.value).toBe('250');
      vi.advanceTimersByTime(300);
      expect(set.mock.calls).toEqual([['rnd.zoom', 2.5]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says under 角色自阴影 what it does', async () => {
    const n = await demoNative(null);
    draw({ ...n, saved: { ...n.saved, 'rnd.quality': 'custom' } }, 'render');
    expect(document.getElementById('set-rnd.selfShadow')!.textContent).toMatch(/让头发、衣服等在(她|他|角色)身上投下阴影/);
  });

  it('greys 活动模式 in 半身, which always stays in place', async () => {
    const n = await demoNative(null);
    const set = vi.fn(async () => true);
    draw({ ...n, saved: { ...n.saved, 'beh.framing': 'bust' } }, 'behavior', { set });
    const stay = document.getElementById('set-beh.stay')!;
    expect(stay.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(within(stay).getByRole('radio', { name: '原地停驻' }));
    expect(set).not.toHaveBeenCalled();
    cleanup();
    draw(n, 'behavior');
    expect(document.getElementById('set-beh.stay')!.hasAttribute('aria-disabled')).toBe(false);
  });

  it('says why 调整镜头 failed in words, without the shell\'s code', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
    // A refusal reaches the page as the shim's Error: `code: detail` with both fields on it.
    vi.spyOn(bridge.app, 'action').mockRejectedValue(Object.assign(new Error('not_implemented: adjust_camera'), { code: 'not_implemented', detail: 'adjust_camera' }));
    const toast = vi.fn();
    draw(await demoNative(null), 'render', { toast });
    fireEvent.click(screen.getByRole('button', { name: '调整镜头' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('调整镜头未完成：当前版本暂不支持', { severity: 'danger' }));
  });
});
