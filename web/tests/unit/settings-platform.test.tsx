import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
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

async function mount(search: string) {
  await pluginsSaved();
  const root = createRootRoute({ component: SettingsPage });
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

  it('lists only the permissions the shell reads, none it does not need here', async () => {
    await mount('&group=privacy');
    await unfoldPerms();
    await waitFor(() => expect(row('microphone')?.textContent).toContain('已允许'));
    for (const id of [...MAC_ONLY, 'notifications']) expect(row(id), id).toBeNull();
    expect(document.body.textContent).not.toContain('此系统不需要');
  });
});
