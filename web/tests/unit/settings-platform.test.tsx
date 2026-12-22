// The settings page on each shell: the Windows shell's capability bits and permission reads hide what Windows has not got
// and name no macOS; the macOS shell keeps every row and its wording.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { leads } from '../../src/features/codex/links';
import { FeaturesPage } from '../../src/pages/features/Page';
import { SettingsPage } from '../../src/pages/settings/Page';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

beforeEach(() => pluginsOn());
afterEach(() => {
  pluginsReset();
  cleanup();
  delete window.agenticComplex;
});

const MAC_ONLY = ['screenRecording', 'accessibility', 'inputMonitoring', 'automation', 'browserAutomation'];

/** The bridge the Windows shell of an installed launch hands the main window: its capability bits, platform and `permissions.status` answer. */
function installWindows() {
  const fake = createFakeBridge({ surface: 'main', still: true, capabilities: { runInTerminal: false, desktopShortcut: true } });
  window.agenticComplex = {
    ...fake,
    platform: 'windows',
    app: { ...fake.app, info: async () => ({ ...(await fake.app.info()), os: 'Windows 10.0.26100' }) },
    permissions: { ...fake.permissions, status: async () => ({ microphone: 'granted' as const }) },
  };
}

async function mount(search: string, page = SettingsPage) {
  await pluginsSaved();
  const root = createRootRoute({ component: page });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1&view=list${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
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

  it('says the permissions the shell does not read are not needed here, with nothing to do on them', async () => {
    await mount('&group=privacy');
    await unfoldPerms();
    await waitFor(() => expect(row('microphone')?.textContent).toContain('已允许'));
    for (const id of [...MAC_ONLY, 'notifications']) {
      expect(row(id)?.querySelector('[data-stub="StatusTag"]')?.textContent, id).toBe('此系统不需要');
      expect(within(row(id) as HTMLElement).queryAllByRole('button', { name: /请求授权|打开系统设置|重新检测/ }), id).toEqual([]);
    }
  });

  it('keeps the rows whose helper ops the Windows helper lacks, each under 未接入', async () => {
    window.agenticComplex = { ...window.agenticComplex!, capabilities: { ...window.agenticComplex!.capabilities, helperWindowText: false,
      helperPushToTalk: false } };
    const unlinked = (id: string) => row(id)?.closest('[data-stub="PowerState"]')?.getAttribute('data-state') ?? null;
    await mount('&item=web', FeaturesPage);
    await waitFor(() => expect(row('web')).not.toBeNull());
    expect([unlinked('wintext'), unlinked('typing')]).toEqual(['unlinked', null]);
    cleanup();
    await mount('&group=keys');
    await waitFor(() => expect(row('hk_quick')).not.toBeNull());
    expect(unlinked('hk_quick')).toBeNull();
    cleanup();
    // 语音's keys are set in its details on 功能.
    await mount('&item=hk_ptt', FeaturesPage);
    await waitFor(() => expect(row('hk_talk')).not.toBeNull());
    expect([unlinked('hk_ptt'), unlinked('hk_talk')]).toEqual(['unlinked', 'unlinked']);
  });

  it('says on 读取窗口文本 that Store apps are recorded by name only, which the macOS shell does not say', async () => {
    const info = () => row('wintext')?.querySelector('[role="tooltip"]')?.textContent ?? '';
    await mount('&item=web', FeaturesPage);
    await waitFor(() => expect(row('wintext')).not.toBeNull());
    expect(info()).toContain('只记录应用名');
    cleanup();
    window.agenticComplex = { ...window.agenticComplex!, platform: 'mac' };
    await mount('&item=web', FeaturesPage);
    await waitFor(() => expect(row('wintext')).not.toBeNull());
    expect(info()).toContain('仅应用状态');
    expect(info()).not.toContain('只记录应用名');
  });

  it('lists no permission row in search before the shell has said which it reads', async () => {
    window.agenticComplex = { ...window.agenticComplex!, permissions: { ...window.agenticComplex!.permissions, status: () => new Promise(() => {}) } };
    await mount('&q=系统权限');
    const found = await screen.findByRole('list', { name: /^搜索结果/ });
    expect(found.getAttribute('aria-label')).toBe('搜索结果 1 项');
    expect(found.textContent).not.toContain('屏幕录制');
  });

  it('keeps 桌面快捷方式 with why its state is unknown when the shell cannot read it', async () => {
    window.agenticComplex = { ...window.agenticComplex!, settings: { ...window.agenticComplex!.settings, desktopShortcut: () => Promise.reject(new Error('read failed')) } };
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    await mount('&group=general');
    await waitFor(() => expect(row('desktopShortcut')?.textContent).toContain('未能读取桌面快捷方式的状态'));
    expect(row('desktopShortcut')?.textContent).toContain('再回来');
    quiet.mockRestore();
  });

  it('finds 桌面快捷方式 in search', async () => {
    await mount('&q=桌面快捷方式');
    expect((await screen.findByRole('list', { name: /^搜索结果/ })).textContent).toContain('桌面快捷方式');
    expect(screen.getByRole('button', { name: /桌面快捷方式/ })).toBeTruthy();
  });

  it('offers no 桌面快捷方式 where the shell says this launch keeps none (a portable or --config launch)', async () => {
    const read = vi.fn(async () => true);
    window.agenticComplex = { ...window.agenticComplex!, capabilities: { ...window.agenticComplex!.capabilities, desktopShortcut: false },
      settings: { ...window.agenticComplex!.settings, desktopShortcut: read } };
    expect(leads({ page: 'settings', group: 'general', item: 'desktopShortcut' })).toBe(false);
    await mount('&group=general');
    await waitFor(() => expect(row('login')).not.toBeNull());
    expect(row('desktopShortcut')).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it('lists no 桌面快捷方式 in search where the shell says this launch keeps none', async () => {
    window.agenticComplex = { ...window.agenticComplex!, capabilities: { ...window.agenticComplex!.capabilities, desktopShortcut: false } };
    await mount('&q=桌面快捷方式');
    expect(await screen.findByText(/^未找到「桌面快捷方式」/)).toBeTruthy();
  });
});

describe('a shell that says it keeps the desktop shortcut', () => {
  beforeEach(() => {
    const fake = createFakeBridge({ surface: 'main', still: true, capabilities: { desktopShortcut: true } });
    window.agenticComplex = { ...fake, platform: 'mac', settings: { ...fake.settings, desktopShortcut: async () => true } };
  });

  it('offers 桌面快捷方式 whatever the platform', async () => {
    expect(leads({ page: 'settings', group: 'general', item: 'desktopShortcut' })).toBe(true);
    await mount('&group=general');
    await waitFor(() => expect(row('desktopShortcut')).not.toBeNull());
  });

  it('finds 桌面快捷方式 in search whatever the platform', async () => {
    await mount('&q=桌面快捷方式');
    expect((await screen.findByRole('list', { name: /^搜索结果/ })).textContent).toContain('桌面快捷方式');
  });
});

describe('a Windows shell that says this launch keeps no desktop shortcut', () => {
  beforeEach(() => {
    window.agenticComplex = { ...createFakeBridge({ surface: 'main', still: true }), platform: 'windows' };
  });

  it('takes the fake bridge\'s word, which keeps none, over the platform', async () => {
    expect(window.agenticComplex!.capabilities.desktopShortcut).toBe(false);
    expect(leads({ page: 'settings', group: 'general', item: 'desktopShortcut' })).toBe(false);
    await mount('&q=桌面快捷方式');
    expect(await screen.findByText(/^未找到「桌面快捷方式」/)).toBeTruthy();
  });
});

describe('settings on the macOS shell', () => {
  beforeEach(() => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  });

  it('lists no 桌面快捷方式 in search, a row only Windows has', async () => {
    await mount('&q=桌面快捷方式');
    expect(await screen.findByText(/^未找到「桌面快捷方式」/)).toBeTruthy();
  });

  it('lists no ACP 智能体 in search while another kernel is chosen, as its table shows under ACP only', async () => {
    await mount('&q=ACP 智能体');
    expect(await screen.findByText(/^未找到「ACP 智能体」/)).toBeTruthy();
  });
});
