import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../../src/data/queryClient';
import { SettingsPage } from '../../src/pages/settings/Page';
import { CommandBar } from '../../src/shell/CommandBar';
import { isDevMode, setDevMode, useDevMode } from '../../src/shell/devMode';
import { visibleRoutes } from '../../src/shell/registry';
import { stubMatchMedia } from './mediaStub';

vi.mock('../../src/shell/toast', async (original) => ({ ...(await original<typeof import('../../src/shell/toast')>()), toast: vi.fn() }));

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.location.hash = '';
});

function Probe() {
  return <span data-testid="dev">{useDevMode() ? 'on' : 'off'}</span>;
}

const client = () => createQueryClient();

function mountAt(component: RouteComponent, search = '') {
  const root = createRootRoute({ component });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={client()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

/** The command bar on 每日简报 with its page menu open. */
async function commandBar() {
  stubMatchMedia();
  mountAt(() => <CommandBar routes={visibleRoutes(isDevMode())} activeId="overview" title="每日简报" tabsRef={noop} rightRef={noop} actionRef={noop} onSearch={noop} />);
  const nav = await screen.findByRole('navigation', { name: '主导航' });
  fireEvent.click(within(nav).getByRole('button', { name: '每日简报' }));
  return nav;
}

const noop = () => {};

describe(' 开发者模式 off', () => {
  beforeEach(() => setDevMode(false));

  it('keeps diagnostics, run records and the other developer pages out of normal navigation', async () => {
    const nav = await commandBar();
    expect(within(nav).queryAllByRole('link')).toEqual([]);
    for (const name of ['每日简报', '对话', '记忆', '角色', '任务']) expect(screen.getByRole('menuitem', { name: new RegExp(`^${name}`) })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: '诊断' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: '运行记录' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: /管线/ })).toBeNull();
  });
});

describe(' settings 关于', () => {
  it('has a 开发者模式 switch that flips useDevMode()', async () => {
    mountAt(() => (
      <>
        <SettingsPage />
        <Probe />
      </>
    ), '&group=about');
    const sw = await screen.findByRole('switch', { name: '开发者模式' });
    expect(screen.getByText('开发者模式', { selector: '*:not(button)' })).toBeTruthy();
    expect(screen.getByTestId('dev').textContent).toBe('on');
    fireEvent.click(sw);
    await waitFor(() => expect(screen.getByTestId('dev').textContent).toBe('off'));
    expect(localStorage.getItem('ef.devMode')).toBe('0');
  });
});
