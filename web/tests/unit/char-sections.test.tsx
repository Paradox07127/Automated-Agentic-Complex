import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { demoNative } from '../../src/mock/settings';
import { SettingRows } from '../../src/pages/settings/SettingRows';
import type { CharTab } from '../../src/pages/settings/sections';
import { SettingsCtx, type SettingsCtxValue } from '../../src/pages/settings/ctx';
import type { Native } from '../../src/pages/settings/native';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

const draw = (n: Native, tab: CharTab, over: Partial<Parameters<typeof SettingRows>[0]> = {}) =>
  render(<SettingRows n={n} tab={tab} set={vi.fn()} setMany={vi.fn(async () => true)} pending={new Set()} {...over} />, { wrapper: ({ children }) => <SettingsCtx.Provider value={{ model: { ok: null, value: () => undefined } } as unknown as SettingsCtxValue}>{children}</SettingsCtx.Provider> });

describe('SettingRows', () => {
  it('takes a typed angle for each axis of the direction ball, kept in range, with the other axis as it is', async () => {
    const n = await demoNative();
    const setMany = vi.fn(async () => true);
    draw({ ...n, saved: { ...n.saved, 'rnd.lightPitch': 10 } }, 'render', { setMany });
    const light = within(document.getElementById('set-rnd.lightYaw')!);
    fireEvent.click(light.getByRole('button', { name: '水平：0°，点击输入' }));
    const yaw = screen.getByRole('spinbutton', { name: '水平（-180–180）' });
    fireEvent.change(yaw, { target: { value: '37.5' } });
    fireEvent.keyDown(yaw, { key: 'Enter' });
    expect(setMany).toHaveBeenLastCalledWith('rnd.lightYaw', { 'rnd.lightYaw': 37.5, 'rnd.lightPitch': 10 }, '主光方向');
    fireEvent.click(light.getByRole('button', { name: '俯仰：10°，点击输入' }));
    const pitch = screen.getByRole('spinbutton', { name: '俯仰（-60–60）' });
    fireEvent.change(pitch, { target: { value: '75' } });
    fireEvent.blur(pitch);
    expect(setMany).toHaveBeenLastCalledWith('rnd.lightYaw', { 'rnd.lightYaw': 37.5, 'rnd.lightPitch': 60 }, '主光方向');
    fireEvent.click(light.getByRole('button', { name: '俯仰：60°，点击输入' }));
    fireEvent.change(screen.getByRole('spinbutton', { name: '俯仰（-60–60）' }), { target: { value: '5' } });
    fireEvent.keyDown(screen.getByRole('spinbutton', { name: '俯仰（-60–60）' }), { key: 'Escape' });
    expect(setMany).toHaveBeenCalledTimes(2);
  });

  it('disables waterVolume when game art is absent and disables unsupported render rows for plain models', async () => {
    const n = await demoNative();
    draw(n, 'behavior');
    const water = document.getElementById('set-waterVolume')!;
    expect(water.getAttribute('aria-disabled')).toBe('true');
    await waitFor(() => expect(water.getAttribute('title')).toContain('画面素材'));
    cleanup();

    draw(n, 'render', { plain: true });
    for (const id of ['rnd.weather', 'rnd.particles', 'rnd.detail']) {
      const el = document.getElementById(`set-${id}`)!;
      expect(el.getAttribute('aria-disabled'), id).toBe('true');
      expect(el.getAttribute('title'), id).toContain('自带的画法');
    }
  });
});
