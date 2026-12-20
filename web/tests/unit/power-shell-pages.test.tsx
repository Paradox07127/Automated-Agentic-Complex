// A page or block whose plug-in is off stays listed and on screen as 已关闭; a lost 后台 reads 未接入.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState, type ComponentType, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../../src/data/queryClient';
import { ChatGate } from '../../src/pages/chat/Gate';
import { OverviewGate } from '../../src/pages/overview/Gate';
import { TasksGate } from '../../src/pages/tasks/Gate';
import { HeaderSlotContext, type HeaderSlotValue } from '../../src/shell/headerSlot';
import { DEFAULT_PLUGINS, setPlugins } from '../../src/shell/plugins';
import { pluginsReset } from './plugins';
import { createFakeBridge } from '../../src/bridge/fake';
import { FACTS_KEY, readMemory } from '../../src/data/memory';
import { MemoryPage } from '../../src/pages/memory/Page';
import { routeOff } from '../../src/shell/switches';
import { route as chatRoute } from '../../src/pages/chat/route';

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
  localStorage.clear();
  window.location.hash = '';
});

const hashQuery = () => new URLSearchParams(window.location.hash.slice(window.location.hash.indexOf('?') + 1));

/** The shell's header and bottom-bar slots, so a page's portalled tabs and buttons land where a test can look. */
function Shell({ Page }: { Page: ComponentType }) {
  const [tabs, setTabs] = useState<HTMLDivElement | null>(null);
  const [right, setRight] = useState<HTMLDivElement | null>(null);
  const [action, setAction] = useState<HTMLDivElement | null>(null);
  const [bottom, setBottom] = useState<HTMLDivElement | null>(null);
  const slot: HeaderSlotValue = { tabs, right, action, bottom };
  return (
    <HeaderSlotContext.Provider value={slot}>
      <div ref={setTabs} data-testid="slot-tabs" />
      <div ref={setRight} data-testid="slot-right" />
      <div ref={setAction} data-testid="slot-action" />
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
  return router;
}

const slotsEmpty = () => ['tabs', 'right', 'action', 'bottom'].every((s) => screen.getByTestId(`slot-${s}`).childElementCount === 0);

describe('每日简报 off', () => {
  it('greys the page under a 已关闭 board leading to its switch, with no tabs or bottom bar to press', async () => {
    mount(OverviewGate);
    const board = await screen.findByRole('status', { name: '每日简报' });
    expect(board.textContent).toContain('已关闭');
    expect(document.querySelector('[inert] [data-page="overview"]')).not.toBeNull();
    expect(slotsEmpty()).toBe(true);
    fireEvent.click(within(board).getByRole('button', { name: /前往开启/ }));
    expect(window.location.hash).toMatch(/^#\/features\?/);
    expect(hashQuery().get('item')).toBe('plugins.daily_brief');
  });
});

describe('任务 off', () => {
  it('greys the page under a 已关闭 board leading to 派发任务和定时任务, with no 派发任务 to press', async () => {
    mount(TasksGate);
    const board = await screen.findByRole('status', { name: '派发任务与定时任务' });
    expect(board.textContent).toContain('已关闭');
    expect(document.querySelector('[inert] [data-page="tasks"]')).not.toBeNull();
    expect(slotsEmpty()).toBe(true);
    fireEvent.click(within(board).getByRole('button', { name: /前往开启/ }));
    expect(window.location.hash).toMatch(/^#\/features\?/);
    expect(hashQuery().get('item')).toBe('plugins.personal_agent');
  });
});

describe('gated pages make no agentd or feed calls', () => {
  beforeEach(() => {
    localStorage.clear();
    pluginsReset();
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    pluginsReset();
    delete window.agenticComplex;
    window.location.hash = '';
  });

  function mountWithRouter(node: ReactNode, initial = '/?still=1') {
    const root = createRootRoute({ component: () => <>{node}</> });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [initial] }) });
    return render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  }

  describe('gates and route gating', () => {
    it('ChatGate allows harness_bridge alone and fires zero agentd/feed calls when both light_ai and harness_bridge are off', async () => {
      const bridge = createFakeBridge({ surface: 'main', still: true });
      const req = vi.spyOn(bridge.agentd, 'request');
      const sub = vi.spyOn(bridge.feed, 'subscribe');
      window.agenticComplex = bridge;

      setPlugins({ 'plugins.light_ai': false, 'plugins.harness_bridge': false });
      expect(routeOff(chatRoute, DEFAULT_PLUGINS)).toBeUndefined();
      expect(routeOff(chatRoute, { ...DEFAULT_PLUGINS, light_ai: false, harness_bridge: false })).toContain('AI 对话');
      expect(routeOff(chatRoute, { ...DEFAULT_PLUGINS, light_ai: false, harness_bridge: true })).toBeUndefined();

      mountWithRouter(<ChatGate />);
      expect(await screen.findByRole('status', { name: /AI 对话/ })).toBeTruthy();
      await act(async () => new Promise((r) => setTimeout(r, 50)));
      expect(req).not.toHaveBeenCalled();
      expect(sub).not.toHaveBeenCalled();
      cleanup();

      setPlugins({ 'plugins.light_ai': false, 'plugins.harness_bridge': true });
      mountWithRouter(<ChatGate />);
      expect(await screen.findByRole('region', { name: '消息' })).toBeTruthy();
    });

    it('OverviewGate and TasksGate render static shells with zero agentd or feed calls when disabled', async () => {
      const bridge = createFakeBridge({ surface: 'main', still: true });
      const req = vi.spyOn(bridge.agentd, 'request');
      const sub = vi.spyOn(bridge.feed, 'subscribe');
      window.agenticComplex = bridge;

      mountWithRouter(<OverviewGate />);
      expect(await screen.findByRole('status', { name: '每日简报' })).toBeTruthy();
      cleanup();

      mountWithRouter(<TasksGate />);
      expect(await screen.findByRole('status', { name: '派发任务与定时任务' })).toBeTruthy();
      await act(async () => new Promise((r) => setTimeout(r, 50)));
      expect(req).not.toHaveBeenCalled();
      expect(sub).not.toHaveBeenCalled();
    });

    it('MemoryPage gates archive reads on light_ai and hides header action button when offline or pipeline', async () => {
      const bridge = createFakeBridge({ surface: 'main', still: true });
      const req = vi.spyOn(bridge.agentd, 'request');
      window.agenticComplex = bridge;
      setPlugins({ 'plugins.light_ai': false });

      function Shell() {
        const [action, setAction] = useState<HTMLDivElement | null>(null);
        const slot: HeaderSlotValue = { tabs: null, right: null, action, bottom: null };
        return (
          <HeaderSlotContext.Provider value={slot}>
            <div ref={setAction} data-testid="slot-action" />
            <MemoryPage />
          </HeaderSlotContext.Provider>
        );
      }

      mountWithRouter(<Shell />);
      expect(await screen.findByRole('status', { name: 'AI 对话' })).toBeTruthy();
      await act(async () => new Promise((r) => setTimeout(r, 50)));
      expect(req.mock.calls.filter(([, p]) => p.startsWith('/memory') || p.startsWith('/summary/runs'))).toEqual([]);
      expect(screen.getByTestId('slot-action').childElementCount).toBe(0);
    });
  });

  describe('MemoryPage with AI 对话 off', () => {
    it('draws none of the facts it cached while on, and no header status', async () => {
      const bridge = createFakeBridge({ surface: 'main', still: true });
      window.agenticComplex = bridge;
      const client = createQueryClient();
      const cached = await readMemory(Date.now());
      client.setQueryData(FACTS_KEY, cached);
      setPlugins({ 'plugins.light_ai': false, 'plugins.daily_brief': true });

      function Shell() {
        const [right, setRight] = useState<HTMLDivElement | null>(null);
        const [bottom, setBottom] = useState<HTMLDivElement | null>(null);
        const slot: HeaderSlotValue = { tabs: null, right, action: null, bottom };
        return (
          <HeaderSlotContext.Provider value={slot}>
            <div ref={setRight} data-testid="slot-right" />
            <div ref={setBottom} data-testid="slot-bottom" />
            <MemoryPage />
          </HeaderSlotContext.Provider>
        );
      }
      const root = createRootRoute({ component: Shell });
      const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
      render(
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      );
      expect(await screen.findByRole('status', { name: 'AI 对话' })).toBeTruthy();
      const text = document.body.textContent ?? '';
      expect(cached.facts.filter((f) => text.includes(f.text))).toEqual([]);
      expect(screen.getByTestId('slot-right').textContent).toBe('');
    });
  });
});
