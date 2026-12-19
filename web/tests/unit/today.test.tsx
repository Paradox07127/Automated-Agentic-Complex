// 今天：sel 跳到任务页、当前任务（回退：按目标或项目分组）、开发者模式关闭时不露内部读数、待处理落点。
import { QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../../src/data/queryClient';
import { A1, T1 } from '../../src/mock/fixtures/ids';
import type { SettingsChange } from '../../src/bridge/protocol';
import { OverviewGate } from '../../src/pages/overview/Gate';
import { resetOnAccessChange } from '../../src/data/accessReset';
import { useLandingFocus } from '../../src/shell/nav';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset } from './plugins';

beforeEach(() => {
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  // 进行中 and 派发任务 need 智能体会话 and 派发任务与定时任务.
  pluginsOn();
});

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
  localStorage.clear();
  pluginsReset();
});

function Landing({ focus }: { focus: string | null }) {
  useLandingFocus(focus, '', true);
  return null;
}

function mount(search = '') {
  const focus = new URLSearchParams(search).get('focus');
  const root = createRootRoute({
    component: () => (
      <>
        <OverviewGate />
        <Landing focus={focus} />
        <ToastHost />
      </>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  const client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

describe('今天', () => {
  it('sel opens on the tasks page, in place of this page in history', async () => {
    const router = mount(`&sel=${T1}`);
    await waitFor(() => expect(router.state.location.pathname).toBe('/tasks'), { timeout: 3000 });
    expect(new URLSearchParams(router.state.location.searchStr).get('sel')).toBe(T1);
    expect(router.history.length).toBe(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('focus=item-<id> lands on the pending item', async () => {
    mount(`&focus=item-${A1}`);
    await waitFor(() => expect(document.querySelector(`[data-nav-target="item-${A1}"]`)?.hasAttribute('data-nav-hl')).toBe(true), { timeout: 3000 });
  });

  it('lists an unresolved approval among the day’s events with 外部智能体接入 the only work plug-in on, as Home links to it', async () => {
    pluginsReset();
    pluginsOn('daily_brief', 'screen_awareness', 'external_access');
    mount();
    await waitFor(() => expect(document.querySelector(`[data-nav-target="item-${A1}"]`)).not.toBeNull(), { timeout: 3000 });
  });
});

describe('a consent change', () => {
  it('drops the cached work-memory reads and reads /memory/sessions again; other settings leave them', async () => {
    const client = createQueryClient();
    let push: (c: SettingsChange) => void = () => {};
    resetOnAccessChange(client, (cb) => {
      push = cb;
      return () => {};
    });
    let reads = 0;
    let rows = ['写了 HostLink 重连'];
    const observer = new QueryObserver(client, {
      queryKey: ['today', null, 'l1', '2026-10-31'],
      queryFn: async () => {
        reads += 1;
        return rows;
      },
    });
    const off = observer.subscribe(() => {});
    await waitFor(() => expect(observer.getCurrentResult().data).toEqual(['写了 HostLink 重连']));
    client.setQueryData(['memory', 'run', 'r1'], { detail: '引用' });
    push({ ids: ['beh.sit'] });
    expect(client.getQueryData(['memory', 'run', 'r1'])).toEqual({ detail: '引用' });
    rows = [];
    push({ ids: ['agent_sessions'] });
    expect(observer.getCurrentResult().data).toBeUndefined();
    expect(client.getQueryData(['memory', 'run', 'r1'])).toBeUndefined();
    await waitFor(() => expect(observer.getCurrentResult().data).toEqual([]));
    expect(reads).toBe(2);
    off();
  });

  it('drops the cached brief day and pipeline reads, which agentd filters by consent too', () => {
    const client = createQueryClient();
    let push: (c: SettingsChange) => void = () => {};
    resetOnAccessChange(client, (cb) => {
      push = cb;
      return () => {};
    });
    client.setQueryData(['brief', 'day', '2026-10-31'], { episodes: [] });
    client.setQueryData(['pipeline', 'episodes', '2026-10-31'], []);
    push({ ids: ['wintext'] });
    expect(client.getQueryData(['brief', 'day', '2026-10-31'])).toBeUndefined();
    expect(client.getQueryData(['pipeline', 'episodes', '2026-10-31'])).toBeUndefined();
  });
});
