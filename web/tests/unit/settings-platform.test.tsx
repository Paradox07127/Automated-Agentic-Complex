import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { SettingsPage } from '../../src/pages/settings/Page';
import { pluginKey } from '../../src/shell/plugins';
import { ToastHost } from '../../src/shell/toast';
import { mountPage } from './mountPage';
import { pluginsOn, pluginsReset, pluginsSaved, setPlugins } from './plugins';

beforeEach(() => pluginsOn());
afterEach(() => {
  pluginsReset();
  cleanup();
  delete window.agenticComplex;
});

const MAC_ONLY = ['screenRecording', 'accessibility', 'inputMonitoring', 'automation', 'browserAutomation'];

/** The bridge the Windows shell of an installed launch hands the main window: its capability bits, platform and `permissions.status` answer. */
function installWindows() {
  const fake = createFakeBridge({ surface: 'main', still: true, capabilities: { desktopShortcut: true } });
  window.agenticComplex = {
    ...fake,
    platform: 'windows',
    app: { ...fake.app, info: async () => ({ ...(await fake.app.info()), os: 'Windows 10.0.26100' }) },
    permissions: { ...fake.permissions, status: async () => ({ microphone: 'granted' as const }) },
  };
}

async function mount(search: string) {
  await pluginsSaved();
  mountPage(SettingsPage, `/?still=1${search}`);
}

const row = (id: string) => document.querySelector(`[data-row="${id}"]`);

/** 系统权限 is one summary line and a fold of a row per permission: flat for three or fewer, open by itself while one is missing, else opened from its head. */
async function unfoldPerms() {
  await waitFor(() => expect(row('perms')).not.toBeNull());
  const head = screen.queryByRole('button', { name: /^各项权限/ });
  if (head?.getAttribute('aria-expanded') === 'false') await act(async () => fireEvent.click(head));
}

describe('settings on the Windows shell', () => {
  beforeEach(installWindows);

  it('lists only the permissions the shell reads, none it does not need here', async () => {
    await mount('&group=privacy');
    await unfoldPerms();
    await waitFor(() => expect(row('microphone')?.textContent).toContain('已允许'));
    for (const id of [...MAC_ONLY, 'notifications']) expect(row(id), id).toBeNull();
    expect(document.body.textContent).not.toContain('此系统不需要');
    fireEvent.change(screen.getByRole('textbox', { name: '搜索设置' }), { target: { value: '系统权限' } });
    expect(await screen.findByRole('button', { name: /麦克风与语音识别/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /屏幕录制/ })).toBeNull();
  });

  it('shows a permission allowed in the system settings once the window gets the focus again', async () => {
    let microphone: 'denied' | 'granted' = 'denied';
    window.agenticComplex!.permissions.status = async () => ({ microphone });
    await mount('&group=privacy');
    await unfoldPerms();
    await waitFor(() => expect(row('microphone')?.textContent).toContain('未允许'));
    microphone = 'granted';
    await act(async () => void window.dispatchEvent(new Event('focus')));
    expect(row('microphone')?.textContent).toContain('已允许');
  });
});

it('permission granted toast lists enabled features from plugins.json, not a stale static list', async () => {
  const fake = createFakeBridge({ surface: 'main', still: true });
  let sr: 'denied' | 'granted' = 'denied';
  window.agenticComplex = {
    ...fake,
    permissions: { ...fake.permissions, status: async () => ({ screenRecording: sr }) },
  };
  setPlugins({ [pluginKey('motion_capture')]: false, [pluginKey('screen_live')]: true, [pluginKey('screen_reading')]: false, [pluginKey('screen_awareness')]: false, [pluginKey('computer_use')]: false, [pluginKey('watch_together')]: false });
  await pluginsSaved();
  mountPage(() => <><SettingsPage /><ToastHost /></>, '/?still=1&group=privacy');
  await unfoldPerms();
  await waitFor(() => expect(row('screenRecording')).not.toBeNull());
  sr = 'granted';
  const recheckBtn = within(row('screenRecording') as HTMLElement).getByRole('button', { name: '重新检测' });
  await act(async () => fireEvent.click(recheckBtn));
  const toast = await screen.findByText(/屏幕录制：已授予/);
  expect(toast.textContent).toContain('实时桌面协作');
  expect(toast.textContent).not.toContain('视频动捕');
});
