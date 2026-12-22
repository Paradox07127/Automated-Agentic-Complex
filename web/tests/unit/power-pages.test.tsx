// 设置页和角色页的未接入：语音服务、后台、本机助手、桌面角色断开时，区块照常出现，顶上一块未接入状态，按钮去设置那一行或重启。
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { Capabilities } from '../../src/bridge';
import type { StreamEvent } from '../../src/bridge/protocol';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { refetchFailedWhenAgentdUp } from '../../src/data/agentdUp';
import { createQueryClient } from '../../src/data/queryClient';
import { DIAG_STATE } from '../../src/mock/diag';
import { MODELS } from '../../src/mock/fixtures/modelSettings';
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
  const client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return client;
}

const settings = async (search: string) => {
  await pluginsSaved();
  return mount('settings', SettingsPage, search);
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

  it('says the compatible API key went with the old address once the backend that dropped it is back, though 未接入 redrew the card', async () => {
    // agentd holds the key until its next start, which drops it for the moved address.
    let keyed = true;
    const models = () => ({ ...MODELS, backends: { ...MODELS.backends, compatible: { ...MODELS.backends.compatible, has_key: keyed } } });
    const fake = createFakeBridge({ surface: 'main', still: true, routes: [{ method: 'GET', path: '/model/settings', handler: () => ({ status: 200, body: models() }) }] });
    let diagEvent!: (e: StreamEvent) => void;
    window.agenticComplex = { ...fake, diag: { subscribe: (on) => ((diagEvent = on), () => {}) } };
    await fake.services.save('llm', { mode: 'url', url: 'http://10.0.0.5:8000/v1', ssh_host: '', start_script: '', command: [], cwd: '' });
    const client = await settings('&group=kernel&item=svc_llm&demo=pi');
    let runtime!: (s: RuntimeSnapshot) => void;
    refetchFailedWhenAgentdUp(client, (cb) => ((runtime = cb), () => {}));
    const snap = await fake.app.runtime();
    const agentd = (state: 'stopped' | 'running') => runtime({ ...snap, processes: { ...snap.processes, agentd: { ...snap.processes.agentd, state } } });
    const LLM = '自建模型接口（兼容 API）';
    await screen.findByRole('region', { name: LLM });
    await waitFor(() => expect(row('svc_llm_key')?.textContent).toContain('已保存'));

    fireEvent.change(screen.getByRole('textbox', { name: `${LLM} 地址` }), { target: { value: 'http://10.0.0.6:8000/v1' } });
    await click(screen.getByRole('button', { name: '应用' }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: `${LLM} 地址` })).toHaveProperty('value', 'http://10.0.0.6:8000/v1'));
    await waitFor(() => expect(screen.getByRole('region', { name: LLM }).querySelector('[data-k="draft"]')).toBeNull());

    act(() => agentd('stopped'));
    await waitFor(() => expect(power(row('svc_llm_key'))).not.toBeNull());
    keyed = false;
    const later = { ...DIAG_STATE, connections: { ...DIAG_STATE.connections, agentd: { ...DIAG_STATE.connections.agentd, started_at: new Date(Date.now() + 60_000).toISOString() } } };
    act(() => {
      agentd('running');
      diagEvent({ event: 'state', id: null, data: JSON.stringify(later) });
    });
    await waitFor(() => expect(power(row('svc_llm_key'))).toBeNull());
    await waitFor(() => expect(row('svc_llm_key')?.textContent).toContain('地址已更改，原有 API Key 已清除，不会发往新地址；请重新填写并保存'));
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
    const note = await screen.findByText('角色画面未运行，修改将在重启角色画面后生效');
    const block = power(note);
    expect(block?.dataset.mode).toBe('block');
    expect(screen.getByRole('button', { name: '调整镜头' }).getAttribute('aria-disabled')).toBe('true');
    await click(within(block!).getByRole('button', { name: '重启角色画面' }));
    expect(restart).toHaveBeenCalledWith('avatar');
  });
});
