import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { StreamEvent } from '../../src/bridge/protocol';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { refetchFailedWhenAgentdUp } from '../../src/data/agentdUp';
import { createQueryClient } from '../../src/data/queryClient';
import { DIAG_STATE } from '../../src/mock/diag';
import { MODELS } from '../../src/mock/fixtures/modelSettings';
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

async function settings(search: string) {
  await pluginsSaved();
  window.location.hash = `#/settings?still=1${search}`;
  const root = createRootRoute({ component: SettingsPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  const client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return client;
}

const row = (id: string) => document.querySelector(`[data-row="${id}"]`);
const power = (el: Element | null) => el?.closest('[data-stub="PowerState"]') as HTMLElement | null;
const click = (el: Element) => act(async () => void fireEvent.click(el));

describe('设置 · 未接入', () => {
  it('says the compatible API key went with the old address once the backend that dropped it is back, though 未接入 redrew the card', async () => {
    // agentd holds the key until its next start, which drops it for the moved address.
    let keyed = true;
    const models = () => ({ ...MODELS, backends: { ...MODELS.backends, compatible: { ...MODELS.backends.compatible, has_key: keyed } }, ...(!keyed && { key_cleared: ['compatible'] }) });
    const fake = createFakeBridge({ surface: 'main', still: true, routes: [{ method: 'GET', path: '/model/settings', handler: () => ({ status: 200, body: models() }) }] });
    let diagEvent!: (e: StreamEvent) => void;
    const listeners = new Set<(s: RuntimeSnapshot) => void>();
    window.agenticComplex = { ...fake, diag: { subscribe: (on) => ((diagEvent = on), () => {}) },
      app: { ...fake.app, onRuntime: (cb) => (listeners.add(cb), () => listeners.delete(cb)) } };
    await fake.services.save('llm', { mode: 'url', url: 'http://10.0.0.5:8000/v1', command: [], cwd: '' });
    const client = await settings('&group=kernel&item=svc_llm&demo=pi');
    refetchFailedWhenAgentdUp(client, window.agenticComplex.app.onRuntime);
    const snap = await fake.app.runtime();
    const agentd = (state: 'stopped' | 'running') => listeners.forEach((cb) => cb({ ...snap, agentd_connection: state === 'running' ? 'connected' : 'offline',
      processes: { ...snap.processes, agentd: { ...snap.processes.agentd, state } } }));
    const LLM = '自建模型接口（兼容 API）';
    await screen.findByRole('region', { name: LLM });
    await waitFor(() => expect(row('svc_llm_key')?.textContent).toContain('已保存'));

    fireEvent.change(screen.getByRole('textbox', { name: `${LLM} 地址` }), { target: { value: 'http://10.0.0.6:8000/v1' } });
    await click(within(screen.getByRole('group', { name: '地址' })).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: `${LLM} 地址` })).toHaveProperty('value', 'http://10.0.0.6:8000/v1'));
    await waitFor(() => expect(screen.queryByText('未保存')).toBeNull());

    act(() => agentd('stopped'));
    await waitFor(() => expect(power(row('svc_llm_key'))).not.toBeNull());
    keyed = false;
    const later = { ...DIAG_STATE, connections: { ...DIAG_STATE.connections, agentd: { ...DIAG_STATE.connections.agentd, started_at: new Date(Date.now() + 60_000).toISOString() } } };
    act(() => {
      agentd('running');
      diagEvent({ event: 'state', id: null, data: JSON.stringify(later) });
    });
    await waitFor(() => expect(power(row('svc_llm_key'))).toBeNull());
    await waitFor(() => expect(row('svc_llm_key')?.textContent).toContain('模型服务地址已更改，原来的 API Key 已清除，请在「API Key」一行重新填写'));
  });
});
