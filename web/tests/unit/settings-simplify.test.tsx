import { cleanup, fireEvent, render, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { demoNative } from '../../src/mock/settings';
import { SettingRows } from '../../src/pages/character/SettingRows';

beforeEach(() => {
  localStorage.clear();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

const draw = async (tab: 'behavior' | 'render', setMany = vi.fn(async () => true), saved: Record<string, boolean | number | string> = {}) => {
  const n = await demoNative(null);
  render(<SettingRows n={{ ...n, saved: { ...n.saved, ...saved } }} tab={tab} set={vi.fn(async () => true)} setMany={setMany} pending={new Set()} offline={false} toast={vi.fn()} />);
  return setMany;
};
const row = (id: string) => document.getElementById(`set-${id}`);

describe('触碰互动', () => {
  it('is one switch writing 分区域触碰响应 and 头部抚摸互动 together', async () => {
    const setMany = await draw('behavior');
    expect(row('beh.pat')).toBeNull();
    const sw = within(row('beh.touch')!).getByRole('switch', { name: '触碰互动' });
    fireEvent.click(sw);
    expect(setMany).toHaveBeenCalledWith({ 'beh.touch': false, 'beh.pat': false }, '触碰互动');
  });
});
