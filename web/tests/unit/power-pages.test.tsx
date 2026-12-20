// 设置页和角色页的未接入：语音服务、后台、本机助手、桌面角色断开时，区块照常出现，顶上一块未接入状态，按钮去设置那一行或重启。
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { Capabilities } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import { FeaturesPage } from '../../src/pages/features/Page';
import { SettingsPage } from '../../src/pages/settings/Page';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

beforeEach(() => pluginsOn());
afterEach(() => {
  pluginsReset();
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
  vi.restoreAllMocks();
});

function install(caps: Partial<Capabilities> = {}) {
  const fake = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = { ...fake, capabilities: { ...fake.capabilities, ...caps } };
  return window.agenticComplex;
}

async function mount(page: string, component: RouteComponent, search: string) {
  window.location.hash = `#/${page}?still=1${search}`;
  const root = createRootRoute({ component });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1&view=list${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const settings = async (search: string) => {
  await pluginsSaved();
  await mount('settings', SettingsPage, search);
};
const features = async (search: string) => {
  await pluginsSaved();
  await mount('features', FeaturesPage, search);
};
const row = (id: string) => document.querySelector(`[data-row="${id}"]`);
const power = (el: Element | null) => el?.closest('[data-stub="PowerState"]') as HTMLElement | null;
const click = (el: Element) => act(async () => void fireEvent.click(el));

describe('设置 · 未接入', () => {
  it('puts the kernel group under 未接入 while the backend is gone, and restarts it from there', async () => {
    const bridge = install();
    const restart = vi.spyOn(bridge.supervisor, 'restart');
    await settings('&group=kernel&demo=agentdoff');
    const block = await waitFor(() => {
      const b = document.querySelector('[data-group="kernel"] [data-stub="PowerState"]') as HTMLElement | null;
      expect(b).not.toBeNull();
      return b!;
    });
    expect(block.dataset.state).toBe('unlinked');
    await click(within(block).getByRole('button', { name: '重启后台服务' }));
    expect(restart).toHaveBeenCalledWith('agentd');
  });

  it('keeps a row whose helper ops are missing, under 未接入 that leads to 系统权限', async () => {
    install({ helperWindowText: false, helperPushToTalk: false });
    await features('&item=wintext');
    await waitFor(() => expect(row('wintext')).not.toBeNull());
    const block = power(row('wintext'));
    expect(block?.dataset.state).toBe('unlinked');
    expect(power(row('web'))).toBeNull();
    await click(within(block!).getByRole('button', { name: '查看系统权限' }));
    expect(window.location.hash).toMatch(/^#\/settings\?group=privacy&item=perms&focus=set-perms/);
  });
});

describe('角色 · 未接入', () => {
  it('shows 未接入 info banner on 设置 › 画面 with 重启角色 while keeping config rows editable', async () => {
    const bridge = install();
    const restart = vi.spyOn(bridge.supervisor, 'restart');
    const s = await bridge.app.runtime();
    const stopped = { ...s, processes: { ...s.processes, avatar: { ...s.processes.avatar, state: 'stopped' as const } } };
    vi.spyOn(bridge.app, 'runtime').mockResolvedValue(stopped);
    vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => (cb(stopped), () => {}));
    await settings('&group=render');
    await screen.findByRole('region', { name: '画质与性能' });
    const note = await screen.findByText('角色进程未运行，修改将在重启角色进程后生效');
    const block = power(note);
    expect(block?.dataset.mode).toBe('block');
    expect(screen.getByRole('button', { name: '调整镜头' }).getAttribute('aria-disabled')).toBe('true');
    await click(within(block!).getByRole('button', { name: '重启角色进程' }));
    expect(restart).toHaveBeenCalledWith('avatar');
  });
});
