// A capability band: its rows open as soon as the switch is saved on (before the backend restarts), with a restart mark and
// the restart button beside the title; the one-line description reaches screen readers; names agree between page and search.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { createQueryClient } from '../../src/data/queryClient';
import { offText } from '../../src/pages/tasks/create';
import { SettingsPage } from '../../src/pages/settings/Page';
import { labelOf, REGISTRY } from '../../src/pages/settings/registry';
import { setRunningPlugins } from '../../src/shell/plugins';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

beforeEach(() => {
  pluginsOn();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
  window.location.hash = '';
});

/** Saves every switch on, then has the backend run all but `off`. */
async function mount(search: string, ...off: string[]) {
  await pluginsSaved();
  setRunningPlugins(Object.fromEntries(PLUGINS.map((p) => [p.id, !off.includes(p.id)])));
  const router = createRouter({ routeTree: createRootRoute({ component: SettingsPage }), history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const row = (id: string) => document.querySelector(`[data-row="${id}"]`) as HTMLElement | null;

describe('能力 band saved on, backend not yet running it', () => {
  it('opens its rows, marks the band as waiting for a restart and restarts the backend from there', async () => {
    await mount('&group=privacy', 'coding_sessions');
    await waitFor(() => expect(row('agent_sessions')).not.toBeNull());
    const band = row('plugins.coding_sessions')!;
    expect(band.textContent).toContain('重启后台服务后生效');
    const restart = vi.spyOn(window.agenticComplex!.supervisor, 'restart');
    await act(async () => void fireEvent.click(within(band).getByRole('button', { name: '重启后台服务' })));
    expect(restart).toHaveBeenCalledWith('agentd');
  });

  it('keeps a band running and saved on without the mark', async () => {
    await mount('&group=privacy');
    await waitFor(() => expect(row('agent_sessions')).not.toBeNull());
    expect(row('plugins.coding_sessions')!.textContent).not.toContain('重启后台服务后生效');
    expect(within(row('plugins.coding_sessions')!).queryByRole('button', { name: '重启后台服务' })).toBeNull();
  });

  it('lets screen readers read the one-line description', async () => {
    await mount('&group=privacy');
    await waitFor(() => expect(row('plugins.coding_sessions')).not.toBeNull());
    const band = row('plugins.coding_sessions')!;
    const hidden = [...band.querySelectorAll('[aria-hidden="true"]')].map((el) => el.textContent).join(' ');
    expect(hidden).not.toContain('读取本机 Claude Code 与 Codex 的会话记录');
    expect(band.textContent).toContain('读取本机 Claude Code 与 Codex 的会话记录');
  });
});

describe('names shared between pages and the settings search', () => {
  it('names the 感知 redaction section as search does', async () => {
    await mount('&group=privacy');
    const section = REGISTRY.find((r) => r.id === 'mask')!.section;
    expect(REGISTRY.find((r) => r.id === 'exclude')!.section).toBe(section);
    expect(await screen.findByRole('region', { name: section })).toBeTruthy();
  });

  it('names 派发任务与定时任务 in the tasks page refusal as the settings row does', () => {
    expect(offText('role')).toContain(labelOf('plugins.personal_agent'));
  });

  it('says read sessions show under 每日简报 › 进行中, where external sessions are listed', async () => {
    await mount('&group=privacy');
    await waitFor(() => expect(row('agent_sessions')?.textContent).toContain('每日简报 › 进行中'));
    expect(row('agent_sessions')!.textContent).not.toContain('任务 › 智能体会话');
  });
});
