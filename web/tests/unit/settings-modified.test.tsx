// 已改动: a row off its schema default says so beside its title, and its ↺ puts that one row back.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { demoNative } from '../../src/mock/settings';
import { SettingRows } from '../../src/pages/character/SettingRows';
import { GeneralGroup } from '../../src/pages/settings/groups/General';
import { KeysGroup } from '../../src/pages/settings/groups/Keys';
import type { Native } from '../../src/pages/settings/native';
import { SetRow } from '../../src/pages/settings/SetRow';
import { pluginsReset } from './plugins';
import { SettingsHost } from './settingsHarness';

let native: Native;

beforeEach(async () => {
  localStorage.clear();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  native = await demoNative(null);
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

const row = (id: string) => document.querySelector(`[data-row="${id}"]`) as HTMLElement;
const saved = (over: Record<string, unknown>): Native => ({ ...native, saved: { ...native.saved, ...over } as Native['saved'] });

describe('a config.json row off its default', () => {
  it('carries 已改动; its ↺ saves the default and the mark goes', async () => {
    native = saved({ uiZoom: 110 });
    render(
      <SettingsHost native={native}>
        <GeneralGroup />
      </SettingsHost>,
    );
    expect(within(row('uiZoom')).getByText('已改动')).toBeTruthy();
    expect(within(row('appTheme')).queryByText('已改动')).toBeNull();
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    await act(async () => void fireEvent.click(within(row('uiZoom')).getByRole('button', { name: '恢复「界面缩放」默认值' })));
    expect(save).toHaveBeenCalledWith({ uiZoom: 100 });
    expect(within(row('uiZoom')).queryByText('已改动')).toBeNull();
    expect(within(row('uiZoom')).queryByRole('button', { name: /^恢复「/ })).toBeNull();
  });

  it('that waits for a backend restart shows the restart mark once put back', async () => {
    native = saved({ proxy: 'http://127.0.0.1:7890' });
    render(
      <SettingsHost native={native}>
        <GeneralGroup />
      </SettingsHost>,
    );
    expect(within(row('proxy')).queryByText('⟳ 重启后台服务后生效')).toBeNull();
    await act(async () => void fireEvent.click(within(row('proxy')).getByRole('button', { name: '恢复「代理」默认值' })));
    expect(within(row('proxy')).getByText('⟳ 重启后台服务后生效')).toBeTruthy();
    expect(within(row('proxy')).queryByText('已改动')).toBeNull();
  });

  it('has no mark for a value the backend keeps, a row that deletes data, or a hot key left unset', () => {
    native = saved({ wintext: true, hk_quick: '' });
    render(
      <SettingsHost native={native} init={{ draft: { maxCost: 2 } }}>
        <SetRow id="maxCost" title="用量上限" control={null} />
        <SetRow id="wintext" title="窗口文字" control={null} />
        <KeysGroup />
      </SettingsHost>,
    );
    for (const id of ['maxCost', 'wintext', 'hk_quick']) expect(within(row(id)).queryByText('已改动'), id).toBeNull();
  });
});

describe('a 角色与桌面 row off its default', () => {
  it('carries 已改动, and its ↺ saves that row only', async () => {
    const set = vi.fn(async () => true);
    render(
      <SettingRows n={saved({ 'beh.sit': false })} tab="behavior" set={set} setMany={vi.fn(async () => true)} pending={new Set()} failed={{}} offline={false} toast={vi.fn()} />,
    );
    const sit = document.getElementById('set-beh.sit')!;
    expect(within(sit).getByText('已改动')).toBeTruthy();
    expect(within(document.getElementById('set-beh.lean')!).queryByText('已改动')).toBeNull();
    fireEvent.click(within(sit).getByRole('button', { name: /^恢复「.+」默认值$/ }));
    expect(set).toHaveBeenCalledWith('beh.sit', true);
    expect(screen.getAllByText('已改动')).toHaveLength(1);
  });
});
