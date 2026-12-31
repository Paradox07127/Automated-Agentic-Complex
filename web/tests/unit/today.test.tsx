import { QueryObserver } from '@tanstack/react-query';
import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { DIAG_STATE_KEY } from '../../src/data/diag';
import { createQueryClient } from '../../src/data/queryClient';
import { A1 } from '../../src/mock/fixtures/ids';
import type { SettingsChange } from '../../src/bridge/protocol';
import { OverviewPage } from '../../src/pages/overview/Page';
import { followSettings } from '../../src/data/accessReset';
import { mountPage } from './mountPage';
import { pluginsOn, pluginsReset } from './plugins';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  localStorage.clear();
  pluginsReset();
});

it('lists an unresolved approval among the day’s events with 外部智能体接入 the only work plug-in on', async () => {
  pluginsOn('daily_brief', 'screen_awareness', 'external_access');
  mountPage(OverviewPage);
  await waitFor(() => expect(document.querySelector(`[data-nav-target="item-${A1}"]`)).not.toBeNull());
});

it('a consent change drops what the pages cached under the old consent and reads it again; other settings leave it', async () => {
  const client = createQueryClient();
  let push: (c: SettingsChange) => void = () => {};
  followSettings(client, (cb) => {
    push = cb;
    return () => {};
  });
  let rows = ['写了 HostLink 重连'];
  const observer = new QueryObserver(client, { queryKey: ['today', 'l1', '2026-10-31'], queryFn: async () => rows });
  const off = observer.subscribe(() => {});
  await waitFor(() => expect(observer.getCurrentResult().data).toEqual(['写了 HostLink 重连']));
  const cached = [['memory', 'run', 'r1'], ['brief', 'day', '2026-10-31'], ['observe', 'evidence', 'e1'], DIAG_STATE_KEY, [...DIAG_STATE_KEY, 'context']];
  for (const key of cached) client.setQueryData(key, '引用');
  push({ ids: ['beh.window'] });
  for (const key of cached) expect(client.getQueryData(key)).toBe('引用');
  rows = [];
  push({ ids: ['wintext'] });
  expect(observer.getCurrentResult().data).toBeUndefined();
  for (const key of cached) expect(client.getQueryData(key), key.join()).toBeUndefined();
  await waitFor(() => expect(observer.getCurrentResult().data).toEqual([]));
  off();
});
