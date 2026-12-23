import { QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { createQueryClient } from '../../src/data/queryClient';
import { A1 } from '../../src/mock/fixtures/ids';
import type { SettingsChange } from '../../src/bridge/protocol';
import { OverviewGate } from '../../src/pages/overview/Gate';
import { resetOnAccessChange } from '../../src/data/accessReset';
import { pluginsOn, pluginsReset } from './plugins';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  localStorage.clear();
  pluginsReset();
});

it('lists an unresolved approval among the day’s events with 外部智能体接入 the only work plug-in on', async () => {
  pluginsOn('daily_brief', 'screen_awareness', 'external_access');
  const router = createRouter({ routeTree: createRootRoute({ component: OverviewGate }), history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(document.querySelector(`[data-nav-target="item-${A1}"]`)).not.toBeNull(), { timeout: 3000 });
});

it('a consent change drops what the pages cached under the old consent and reads it again; other settings leave it', async () => {
  const client = createQueryClient();
  let push: (c: SettingsChange) => void = () => {};
  resetOnAccessChange(client, (cb) => {
    push = cb;
    return () => {};
  });
  let rows = ['写了 HostLink 重连'];
  const observer = new QueryObserver(client, { queryKey: ['today', null, 'l1', '2026-10-31'], queryFn: async () => rows });
  const off = observer.subscribe(() => {});
  await waitFor(() => expect(observer.getCurrentResult().data).toEqual(['写了 HostLink 重连']));
  const cached = [['memory', 'run', 'r1'], ['brief', 'day', '2026-10-31'], ['pipeline', 'episodes', '2026-10-31'], ['observe', 'evidence', 'e1']];
  for (const key of cached) client.setQueryData(key, '引用');
  push({ ids: ['beh.sit'] });
  for (const key of cached) expect(client.getQueryData(key)).toBe('引用');
  rows = [];
  push({ ids: ['wintext'] });
  expect(observer.getCurrentResult().data).toBeUndefined();
  for (const key of cached) expect(client.getQueryData(key), key.join()).toBeUndefined();
  await waitFor(() => expect(observer.getCurrentResult().data).toEqual([]));
  off();
});
