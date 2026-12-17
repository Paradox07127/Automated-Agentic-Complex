// A page or block whose plug-in is off stays listed and on screen as 已关闭; a lost 后台 reads 未接入.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState, type ComponentType, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import { ChatGate } from '../../src/pages/chat/Gate';
import { HomePage } from '../../src/pages/home/Page';
import { OverviewGate } from '../../src/pages/overview/Gate';
import { OverviewPage } from '../../src/pages/overview/Page';
import { TasksGate } from '../../src/pages/tasks/Gate';
import { TasksPage } from '../../src/pages/tasks/Page';
import { paletteItems } from '../../src/shell/CmdPalette.data';
import { HeaderSlotContext, type HeaderSlotValue } from '../../src/shell/headerSlot';
import { DEFAULT_PLUGINS, setPlugins } from '../../src/shell/plugins';
import { visibleRoutes } from '../../src/shell/registry';
import { Menu } from '../../src/ui';
import { pluginsOn, pluginsReset } from './plugins';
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

describe('menus, ⌘K and the hotkeys', () => {
  it('list a plug-in page while its plug-in is off; developer pages still wait for 开发者模式', () => {
    const ids = visibleRoutes(false).map((r) => r.id);
    expect(ids).toEqual(expect.arrayContaining(['overview', 'tasks']));
    for (const id of ['diag', 'pipeline']) expect(ids).not.toContain(id);
  });

  it('⌘K lists the off page marked 已关闭 and still opens it; 屏幕识读 and 重新检测内核 are there, off with their reason', () => {
    const items = paletteItems('', visibleRoutes(false), undefined, {}, {}, DEFAULT_PLUGINS);
    const page = items.find((i) => i.key === 'page-overview')!;
    expect(page.hint).toBe('已关闭');
    expect(page.run).toEqual({ kind: 'nav', target: { page: 'overview' } });
    expect(items.find((i) => i.key === 'look')?.run).toEqual({ kind: 'off', reason: '已关闭：请在「功能」开启「屏幕识读」' });
    expect(items.find((i) => i.key === 'recheck')?.run).toEqual({ kind: 'recheck' });
    const all = { ...DEFAULT_PLUGINS, screen_awareness: true, daily_brief: true, screen_reading: true, harness_bridge: true };
    const on = paletteItems('', visibleRoutes(false), undefined, {}, {}, all);
    expect(on.find((i) => i.key === 'page-overview')?.hint).toBe('');
    expect(on.find((i) => i.key === 'look')?.run.kind).toBe('desktop');
  });

  it('a menu item marked off shows 已关闭 with its reason and can still be chosen', () => {
    const onSelect = vi.fn();
    render(<Menu label="页面" open items={[{ kind: 'item', label: '每日简报', off: '已关闭：设置里关着「每日简报」', onSelect }]} />);
    const item = screen.getByRole('menuitem', { name: '每日简报' });
    expect(item.getAttribute('aria-disabled')).toBeNull();
    expect(item.getAttribute('aria-description')).toBe('已关闭：设置里关着「每日简报」');
    expect(item.querySelector('[data-off]')).not.toBeNull();
    fireEvent.click(item);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });
});

describe('每日简报 off', () => {
  it('greys the page under a 已关闭 board leading to its switch, with no tabs or bottom bar to press', async () => {
    mount(OverviewGate);
    const board = await screen.findByRole('status', { name: '每日简报' });
    expect(board.textContent).toContain('已关闭');
    expect(board.textContent).toContain('每日简报还没开启。开启后，每天汇总');
    expect(board.textContent).not.toContain('已在设置中关闭');
    expect(document.querySelector('[inert] [data-page="overview"]')).not.toBeNull();
    expect(slotsEmpty()).toBe(true);
    fireEvent.click(within(board).getByRole('button', { name: /前往开启/ }));
    expect(window.location.hash).toMatch(/^#\/features\?/);
    expect(hashQuery().get('item')).toBe('plugins.daily_brief');
  });

  it('still opens a task asked of it on the tasks page', async () => {
    const router = mount(OverviewGate, '&sel=t-9');
    await waitFor(() => expect(router.history.location.pathname).toBe('/tasks'));
    expect(new URLSearchParams(router.history.location.search).get('sel')).toBe('t-9');
  });

  it('leaves the page alone while it is on', async () => {
    pluginsOn('screen_awareness', 'daily_brief');
    mount(OverviewGate);
    await waitFor(() => expect(document.querySelector('[data-page="overview"]')).not.toBeNull());
    expect(document.querySelector('[inert]')).toBeNull();
  });
});

describe('每日简报 blocks', () => {
  it('shows 进行中 as 已关闭 with 派发任务与定时任务 and 智能体会话 both off, leading to 派发任务和定时任务', async () => {
    pluginsOn('daily_brief');
    mount(OverviewPage);
    const strip = await screen.findByRole('status', { name: '进行中' }, { timeout: 3000 });
    expect(strip.textContent).toContain('已关闭');
    expect(strip.textContent).not.toContain('已在设置中关闭');
    fireEvent.click(within(strip).getByRole('button', { name: /^开启派发任务与定时任务/ }));
    expect(window.location.hash).toMatch(/^#\/features\?/);
    expect(hashQuery().get('item')).toBe('plugins.personal_agent');
    fireEvent.click(within(strip).getByRole('button', { name: '开启智能体会话' }));
    expect(window.location.hash).toMatch(/^#\/features\?/);
    expect(hashQuery().get('item')).toBe('plugins.coding_sessions');
  });

  it('says 后台 未接入 with 重启后台 when agentd is lost, in place of the old bar', async () => {
    pluginsOn('daily_brief');
    const restart = vi.spyOn(getBridge().supervisor, 'restart').mockResolvedValue();
    vi.spyOn(getBridge().agentd, 'connection').mockResolvedValue('offline');
    mount(OverviewPage);
    const strip = await screen.findByRole('status', { name: '后台服务' }, { timeout: 3000 });
    expect(strip.textContent).toContain('未接入');
    await act(async () => fireEvent.click(within(strip).getByRole('button', { name: /重启后台/ })));
    expect(restart).toHaveBeenCalledWith('agentd');
  });
});

describe('任务 off', () => {
  it('greys the page under a 已关闭 board leading to 派发任务和定时任务, with no 派发任务 to press', async () => {
    mount(TasksGate);
    const board = await screen.findByRole('status', { name: '派发任务与定时任务' });
    expect(board.textContent).toContain('已关闭');
    expect(board.textContent).toContain('派发任务与定时任务还没开启。在「功能」中开启后，');
    expect(document.querySelector('[inert] [data-page="tasks"]')).not.toBeNull();
    expect(slotsEmpty()).toBe(true);
    fireEvent.click(within(board).getByRole('button', { name: /前往开启/ }));
    expect(window.location.hash).toMatch(/^#\/features\?/);
    expect(hashQuery().get('item')).toBe('plugins.personal_agent');
  });

  it('shows 智能体会话 as 已关闭 over the list while 派发任务与定时任务 is on', async () => {
    pluginsOn('personal_agent');
    mount(TasksPage);
    const strip = await screen.findByRole('status', { name: '智能体会话' }, { timeout: 3000 });
    expect(strip.textContent).toContain('已关闭');
    expect(strip.textContent).toContain('智能体会话还没开启。在「功能 › 智能体会话」中开启后，这里显示');
    fireEvent.click(within(strip).getByRole('button', { name: /前往开启/ }));
    expect(window.location.hash).toMatch(/^#\/features\?/);
    expect(hashQuery().get('item')).toBe('plugins.coding_sessions');
  });
});

describe('对话 off', () => {
  it('keeps the page\'s character tabs and 停止 out of the top bar', async () => {
    pluginsOn();
    setPlugins({ 'plugins.light_ai': false });
    mount(ChatGate);
    const board = await screen.findByRole('status', { name: 'AI 对话' });
    expect(board.textContent).toContain('AI 对话还没开启。在「功能」中开启后，');
    expect(slotsEmpty()).toBe(true);
  });
});

describe('主页 with the plug-ins at their defaults', () => {
  it('keeps 定时 and 屏幕识读 on their keys, dim and pressable, saying 已关闭', async () => {
    mount(HomePage);
    const tools = await screen.findByRole('group', { name: '工具' });
    for (const name of ['定时', '屏幕识读']) {
      const key = within(tools).getByRole('button', { name });
      expect(key.hasAttribute('disabled')).toBe(false);
      expect(key.hasAttribute('data-dormant')).toBe(true);
      expect(key.getAttribute('title')).toMatch(/^已关闭：/);
      expect(key.getAttribute('aria-description')).toMatch(/^已关闭：/);
    }
  });

  it('leaves 待处理 out and puts no 已关闭 block on the disc', async () => {
    mount(HomePage);
    await screen.findByRole('region', { name: '现在' });
    expect(screen.queryByRole('button', { name: /^待处理/ })).toBeNull();
    expect(screen.queryByRole('status', { name: '任务与简报' })).toBeNull();
  });

  it('says 后台 未接入 when the read finds agentd lost', async () => {
    vi.spyOn(getBridge().agentd, 'connection').mockResolvedValue('offline');
    mount(HomePage);
    const status = await screen.findByRole('group', { name: '组件状态' });
    await vi.waitFor(() => expect(status.textContent).toMatch(/^后台未连接/));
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
