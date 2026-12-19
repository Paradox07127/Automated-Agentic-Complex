// The settings page on each shell: the Windows shell's capability bits and permission reads hide what Windows has not got
// and name no macOS; the macOS shell keeps every row and its wording.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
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

/** The bridge the Windows shell hands the main window: its capability bits, platform and `permissions.status` answer. */
function installWindows() {
  const fake = createFakeBridge({ surface: 'main', still: true, capabilities: { runInTerminal: false } });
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

  /** Each group with a text that shows once its reads are in. */
  const LOADED: Array<[group: string, id: string, text: string]> = [
    ['general', 'sysnotify', '通知'],
    ['keys', 'hk_quick', '系统「切换输入法」'],
    ['privacy', 'perms', '全部已授予'],
    ['about', 'ver', 'Windows 10.0.26100'],
  ];
  it.each(LOADED)('names no macOS in %s', async (group, id, text) => {
    await mount(`&group=${group}`);
    await waitFor(() => expect(row(id)?.textContent).toContain(text));
    expect(document.body.textContent).not.toContain('macOS');
  });

  it('calls the system notification switch a Windows one and the Ctrl+Space clash the system\'s', async () => {
    await mount('&group=general');
    expect(await screen.findByRole('switch', { name: '使用系统通知' })).toBeTruthy();
    cleanup();
    await mount('&group=keys');
    await waitFor(() => expect(document.getElementById('set-hk_quick-desc')?.textContent).toBe('和系统「切换输入法」冲突'));
    expect(within(row('hk_quick') as HTMLElement).getByRole('button', { name: '改用 Ctrl+Alt+Space' })).toBeTruthy();
  });

  it('spells the keys out instead of the macOS glyphs', async () => {
    await mount('&group=keys');
    // A combo is a cap per key, split where the Windows text has a +.
    await waitFor(() => expect([...row('hk_quick')!.querySelectorAll('kbd')].map((k) => k.textContent)).toEqual(['Ctrl', 'Space']));
    expect([...row('hk_cmdk')!.querySelectorAll('kbd')].map((k) => k.textContent)).toEqual(['Ctrl', 'K']);
    expect([...row('hk_page_chat')!.querySelectorAll('kbd')].map((k) => k.textContent)).toEqual(['Ctrl', '2']);
    expect(document.body.textContent).not.toMatch(/[⌘⌃⌥⇧]/);
    cleanup();
    await mount('&group=general');
    await waitFor(() => expect(row('capHide')?.textContent).toContain('启用渲染器屏幕采集保护'));
    expect(document.body.textContent).not.toMatch(/[⌘⌃⌥⇧]/);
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

  it('lists no permission row in search before the shell has said which it reads', async () => {
    window.agenticComplex = { ...window.agenticComplex!, permissions: { ...window.agenticComplex!.permissions, status: () => new Promise(() => {}) } };
    await mount('&q=系统权限');
    const found = await screen.findByRole('list', { name: /^搜索结果/ });
    expect(found.getAttribute('aria-label')).toBe('搜索结果 1 项');
    expect(found.textContent).not.toContain('屏幕录制');
  });

  it('finds every permission row and no macOS row in search', async () => {
    await mount('&q=系统权限');
    // The summary row and each permission, those the shell does not read included, once its read is in.
    expect((await screen.findByRole('list', { name: '搜索结果 8 项' })).textContent).toContain('麦克风与语音识别');
    cleanup();
    await mount('&q=通知');
    const found = await screen.findByRole('list', { name: /^搜索结果/ });
    expect(found.textContent).toContain('使用系统通知');
    expect(found.textContent).not.toContain('macOS');
    cleanup();
    await mount('&q=macOS');
    expect(await screen.findByText(/^未找到「macOS」，/)).toBeTruthy();
  });
});

describe('settings on the macOS shell', () => {
  beforeEach(() => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  });

  it('keeps every permission row and the macOS wording', async () => {
    await mount('&group=privacy');
    await unfoldPerms();
    expect((await screen.findAllByText('屏幕录制')).length).toBeGreaterThan(0);
    for (const id of [...MAC_ONLY, 'microphone', 'notifications']) expect(row(id), id).not.toBeNull();
    cleanup();
    await mount('&group=general');
    expect(await screen.findByRole('switch', { name: '使用系统通知' })).toBeTruthy();
    cleanup();
    await mount('&group=general');
    await waitFor(() => expect(row('capHide')?.textContent).toContain('按 ⌃⌥H 重新显示'));
    cleanup();
    await mount('&group=keys');
    await waitFor(() => expect(document.getElementById('set-hk_quick-desc')?.textContent).toBe('和 macOS「切换输入法」冲突'));
    expect(within(row('hk_quick') as HTMLElement).getByRole('button', { name: '改用 ⌃⌥Space' })).toBeTruthy();
    cleanup();
    await mount('&q=系统权限');
    expect(await screen.findByRole('list', { name: '搜索结果 8 项' })).toBeTruthy();
  });
});
