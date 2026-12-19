// The rows only a developer needs, 触碰互动, the merged 关于 tab and the 外部内核 route.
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

const DEV = ['routes', 'piTools', 'agentd', 'devparams', 'runsrc', 'exe', 'provider', 'apiBase', 'unpricedIn', 'unpricedOut', 'logdir'];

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

describe('rows only a developer needs', () => {
  it('hide outside 开发者模式 and leave the search, keeping their entries', () => {
    const all = Object.fromEntries(Object.keys(DEFAULT_PLUGINS).map((p) => [p, true])) as typeof DEFAULT_PLUGINS;
    for (const id of DEV) {
      expect(rowShown(id, all, false), id).toBe(false);
      expect(rowShown(id, all, true), id).toBe(true);
    }
    expect(searchSettings('日志目录').map((r) => r.id)).toContain('logdir');
  });

  it('do not include 实时桌面协作: its switch and its rows show to everyone', () => {
    const all = Object.fromEntries(Object.keys(DEFAULT_PLUGINS).map((p) => [p, true])) as typeof DEFAULT_PLUGINS;
    for (const id of ['plugins.screen_live', 'liveAppearance', 'liveModel', 'liveScope']) expect(rowShown(id, all, false), id).toBe(true);
  });

  it('are troubleshooting and engine wiring: every 外观, 角色与桌面 and 画面 row and the run\'s spending limit show to everyone', async () => {
    setDevMode(false);
    expect(REGISTRY.filter((r) => r.dev).map((r) => r.id).sort()).toEqual([...DEV].sort());
    for (const id of ['glassAlpha', 'maxCost']) expect(rowShown(id, DEFAULT_PLUGINS, false), id).toBe(true);
    await draw('behavior');
    for (const id of ['beh.inertia', 'beh.bubbleOpacity', 'beh.watch', 'beh.face', 'beh.mood']) expect(row(id), id).not.toBeNull();
    cleanup();
    await draw('render', undefined, { 'rnd.quality': 'custom' });
    for (const id of ['rnd.yaw', 'rnd.zoom', 'rnd.lights', 'rnd.selfShadow', 'rnd.shadow', 'rnd.texture', 'rnd.sharpen']) expect(row(id), id).not.toBeNull();
    expect(screen.getByRole('button', { name: '调整镜头' })).toBeTruthy();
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
    for (const id of ['archive', 'datadir', 'delall']) expect(REGISTRY.find((r) => r.id === id)?.group, id).toBe('privacy');
    // 屏幕感知's own records are deleted in its details on 功能.
    for (const id of ['delrecent', 'delact']) expect(REGISTRY.find((r) => r.id === id)?.group, id).toBe('perm');
    expect(REGISTRY.find((r) => r.id === 'reset')?.group).toBe('about');
  });

  it('send 外部内核 to the kernel table, where picking another kernel turns it on', () => {
    expect(switchRoute('harness_bridge')).toEqual({ page: 'settings', group: 'kernel', item: 'kernel' });
  });
});
