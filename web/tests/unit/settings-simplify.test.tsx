// 行为, 画面, 关于 rows only a developer needs, 触碰互动, the camera's ↺ beside 调整镜头, the merged 关于 tab and the 外部内核 route.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { SETTING_GROUPS } from '../../src/domain/pageTabs';
import { demoNative } from '../../src/mock/settings';
import { SettingRows } from '../../src/pages/character/SettingRows';
import { REGISTRY, rowShown, searchSettings } from '../../src/pages/settings/registry';
import { setDevMode } from '../../src/shell/devMode';
import { DEFAULT_PLUGINS } from '../../src/shell/plugins';
import { switchRoute } from '../../src/shell/switches';

const DEV = ['glassAlpha', 'beh.inertia', 'beh.bubbleOpacity', 'beh.watch', 'beh.face', 'beh.mood', 'maxCost', 'logdir',
  'rnd.yaw', 'rnd.pitch', 'rnd.zoom', 'rnd.bustYaw', 'rnd.bustPitch', 'rnd.bustDistance', 'rnd.bustFov'];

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
  render(<SettingRows n={{ ...n, saved: { ...n.saved, ...saved } }} tab={tab} set={vi.fn(async () => true)} setMany={setMany} pending={new Set()} failed={{}} offline={false} toast={vi.fn()} />);
  return setMany;
};
const row = (id: string) => document.getElementById(`set-${id}`);

describe('rows only a developer needs', () => {
  it('hide outside 开发者模式 and leave the search, keeping their entries', () => {
    for (const id of DEV) {
      expect(REGISTRY.find((r) => r.id === id)?.dev, id).toBe(true);
      expect(rowShown(id, DEFAULT_PLUGINS, false), id).toBe(false);
      expect(rowShown(id, DEFAULT_PLUGINS, true), id).toBe(true);
    }
    expect(searchSettings('惯性').map((r) => r.id)).toContain('beh.inertia');
  });

  it('are not drawn on 行为 and 画面 outside 开发者模式; 调整镜头 stays', async () => {
    setDevMode(false);
    await draw('behavior');
    for (const id of ['beh.inertia', 'beh.bubbleOpacity', 'beh.watch', 'beh.face', 'beh.mood']) expect(row(id), id).toBeNull();
    cleanup();
    await draw('render');
    for (const id of ['rnd.yaw', 'rnd.pitch', 'rnd.zoom']) expect(row(id), id).toBeNull();
    expect(screen.getByRole('button', { name: '调整镜头' })).toBeTruthy();
  });

  it('give 镜头 one ↺ for the hidden values that are off their defaults', async () => {
    setDevMode(false);
    const setMany = await draw('render', undefined, { 'rnd.yaw': 30 });
    fireEvent.click(screen.getByRole('button', { name: '恢复「镜头」默认值' }));
    expect(setMany).toHaveBeenCalledWith({ 'rnd.yaw': 0 }, '镜头');
  });
});

describe('触碰互动', () => {
  it('is one switch writing 分区域触碰响应 and 头部抚摸互动 together', async () => {
    const setMany = await draw('behavior');
    expect(row('beh.pat')).toBeNull();
    const sw = within(row('beh.touch')!).getByRole('switch', { name: '触碰互动' });
    fireEvent.click(sw);
    expect(setMany).toHaveBeenCalledWith({ 'beh.touch': false, 'beh.pat': false }, '触碰互动');
  });
});

describe('tabs', () => {
  it('are eight: 数据 is part of 隐私与数据, and 恢复默认设置 stays in 关于', () => {
    expect(SETTING_GROUPS.map((g) => g.label)).toEqual(['通用', '角色与桌面', '画面', '功能', 'AI 引擎', '隐私与数据', '快捷键', '关于']);
    for (const id of ['archive', 'datadir', 'delrecent', 'delact', 'delall']) expect(REGISTRY.find((r) => r.id === id)?.group, id).toBe('privacy');
    expect(REGISTRY.find((r) => r.id === 'reset')?.group).toBe('about');
  });

  it('send 外部内核 to the kernel table, where picking another kernel turns it on', () => {
    expect(switchRoute('harness_bridge')).toEqual({ page: 'settings', group: 'kernel', item: 'kernel' });
  });
});
