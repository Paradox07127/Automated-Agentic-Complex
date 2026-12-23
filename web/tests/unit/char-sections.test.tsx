import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { demoNative } from '../../src/mock/settings';
import { SettingRows } from '../../src/pages/character/SettingRows';
import type { CharTab } from '../../src/pages/character/sections';
import { SettingsCtx, type SettingsCtxValue } from '../../src/pages/settings/ctx';
import type { Native } from '../../src/pages/settings/native';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

const draw = (n: Native, tab: CharTab, over: Partial<Parameters<typeof SettingRows>[0]> = {}) =>
  render(<SettingRows n={n} tab={tab} set={vi.fn()} setMany={vi.fn(async () => true)} pending={new Set()} offline={false} toast={vi.fn()} {...over} />, { wrapper: ({ children }) => <SettingsCtx.Provider value={{ model: { ok: null, value: () => undefined } } as unknown as SettingsCtxValue}>{children}</SettingsCtx.Provider> });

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
});
