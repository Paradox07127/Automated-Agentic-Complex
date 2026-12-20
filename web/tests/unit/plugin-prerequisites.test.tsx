// A plug-in that is on but whose `requires` plug-in is off is not usable: its menus, ⌘K, keys and page gate say what to turn on
// first and lead to that plug-in's card. 任务 opens for 智能体会话 alone, without 派发任务与定时任务's parts.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState, type ComponentType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { OverviewGate } from '../../src/pages/overview/Gate';
import { TasksGate } from '../../src/pages/tasks/Gate';
import { route as tasksRoute } from '../../src/pages/tasks/route';
import { setDevMode } from '../../src/shell/devMode';
import { HeaderSlotContext, type HeaderSlotValue } from '../../src/shell/headerSlot';
import { DEFAULT_PLUGINS, pluginKey, setPlugins, type PluginState } from '../../src/shell/plugins';
import { routeBlock, routeOff } from '../../src/shell/switches';
import { pluginsReset } from './plugins';
import type { PluginId } from '../../../protocol/plugins/plugins.generated.mts';

const only = (...on: PluginId[]): PluginState =>
  Object.fromEntries(Object.keys(DEFAULT_PLUGINS).map((id) => [id, on.includes(id as PluginId)])) as PluginState;

const use = (...on: PluginId[]) => setPlugins(Object.fromEntries(Object.keys(DEFAULT_PLUGINS).map((id) => [pluginKey(id as PluginId), on.includes(id as PluginId)])));

const NEEDS_AWARENESS = '需要先开启：屏幕感知';
const NEEDS_ENGINE = '需要先开启：AI 对话 或 外部内核接入';

beforeEach(() => {
  localStorage.clear();
  pluginsReset();
  window.location.hash = '';
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  pluginsReset();
  delete window.agenticComplex;
  localStorage.clear();
  window.location.hash = '';
});

const hashQuery = () => new URLSearchParams(window.location.hash.slice(window.location.hash.indexOf('?') + 1));

function Shell({ Page }: { Page: ComponentType }) {
  const [tabs, setTabs] = useState<HTMLDivElement | null>(null);
  const [bottom, setBottom] = useState<HTMLDivElement | null>(null);
  const slot: HeaderSlotValue = { tabs, right: null, action: null, bottom };
  return (
    <HeaderSlotContext.Provider value={slot}>
      <div ref={setTabs} data-testid="slot-tabs" />
      <div ref={setBottom} data-testid="slot-bottom" />
      <Page />
    </HeaderSlotContext.Provider>
  );
}

function mount(Page: ComponentType, search = '') {
  const root = createRootRoute({ component: () => <Shell Page={Page} /> });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe('routeOff with a prerequisite off', () => {
  it('names each part of an `a|b` requirement and leads to the first', () => {
    const p = only('personal_agent');
    expect(routeOff(tasksRoute, p)).toBe(NEEDS_ENGINE);
    expect(routeBlock(tasksRoute, p)?.to).toEqual({ page: 'features', item: 'plugins.light_ai' });
    expect(routeOff(tasksRoute, only('personal_agent', 'harness_bridge'))).toBeUndefined();
  });
});

describe('page gates with a prerequisite off', () => {
  it('每日简报 on with 屏幕感知 off greys the briefing and leads to 屏幕感知', async () => {
    use('light_ai', 'daily_brief');
    mount(OverviewGate);
    const board = await screen.findByRole('status', { name: '每日简报' });
    expect(board.textContent).toContain(NEEDS_AWARENESS);
    expect(document.querySelector('[inert] [data-page="overview"]')).not.toBeNull();
    fireEvent.click(within(board).getByRole('button', { name: /前往开启/ }));
    expect(window.location.hash).toMatch(/^#\/features\?/);
    expect(hashQuery().get('item')).toBe('plugins.screen_awareness');
  });

  it('派发任务与定时任务 on with every engine off greys 任务 and leads to AI 对话', async () => {
    use('personal_agent');
    mount(TasksGate);
    const board = await screen.findByRole('status', { name: '派发任务与定时任务' });
    expect(board.textContent).toContain(NEEDS_ENGINE);
    fireEvent.click(within(board).getByRole('button', { name: /前往开启/ }));
    expect(hashQuery().get('item')).toBe('plugins.light_ai');
  });
});

describe('任务 with 智能体会话 alone', () => {
  it('lists sessions and approvals without 定时, 派发任务 or a schedules read, and leads to 派发任务与定时任务', async () => {
    setDevMode(true);
    const bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
    const req = vi.spyOn(bridge.agentd, 'request');
    use('light_ai', 'coding_sessions');
    mount(TasksGate);
    await waitFor(() => expect(document.querySelector('[data-row]')).not.toBeNull());
    expect(document.querySelector('[inert] [data-page="tasks"]')).toBeNull();
    const tabs = screen.getByTestId('slot-tabs');
    expect(within(tabs).queryByRole('tab', { name: /定时/ })).toBeNull();
    expect(within(tabs).getByRole('tab', { name: /进行中/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /派发任务/ })).toBeNull();
    const block = screen.getByRole('status', { name: '派发任务与定时任务' });
    expect(block.textContent).toContain('已关闭');
    fireEvent.click(within(block).getByRole('button', { name: /前往开启/ }));
    expect(hashQuery().get('item')).toBe('plugins.personal_agent');
    fireEvent.keyDown(document, { key: 'n', metaKey: true });
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(screen.queryByRole('form', { name: '派发任务' })).toBeNull();
    const paths = req.mock.calls.map(([, p]) => p);
    expect(paths.filter((p) => p.startsWith('/schedules') || p.startsWith('/agent/scopes'))).toEqual([]);
  });
});
