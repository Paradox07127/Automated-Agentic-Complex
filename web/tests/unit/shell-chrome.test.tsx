import { useState, type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { CmdPalette } from '../../src/shell/CmdPalette';
import { paletteItems } from '../../src/shell/CmdPalette.data';
import { CommandBar } from '../../src/shell/CommandBar';
import { HeaderSlotContext, PageHeaderSlot } from '../../src/shell/headerSlot';
import { NotFound } from '../../src/shell/Placeholder';
import { pageRoutes, useVisibleRoutes, visibleRoutes } from '../../src/shell/registry';
import { setDevMode } from '../../src/shell/devMode';
import { Tabs } from '../../src/ui';
import { stubMatchMedia } from './mediaStub';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

/** The shell's slots around the command bar, as Layout wires them; `page` fills them through PageHeaderSlot. A breadcrumb
 *  page's tabs go to the top of its content, as in Layout. */
function Shell({ activeId, page }: { activeId: string; page?: ReactNode }) {
  const [tabs, setTabs] = useState<HTMLDivElement | null>(null);
  const [right, setRight] = useState<HTMLDivElement | null>(null);
  const [action, setAction] = useState<HTMLDivElement | null>(null);
  const [bottom, setBottom] = useState<HTMLDivElement | null>(null);
  const route = pageRoutes.find((r) => r.id === activeId);
  const title = route?.title ?? '';
  return (
    <HeaderSlotContext.Provider value={{ tabs, right, action, bottom }}>
      <CommandBar routes={useVisibleRoutes()} activeId={activeId} title={title} tabsRef={setTabs} rightRef={setRight} actionRef={setAction} />
      {route?.bar === 'crumbs' && <div ref={setTabs} data-page-tabs="" />}
      <div ref={setBottom} data-shell="bottom-bar" data-slot="bottom" data-theme="dark" />
      {page}
    </HeaderSlotContext.Provider>
  );
}

async function mountCommandBar(activeId: string, page?: () => ReactNode) {
  const root = createRootRoute({ component: () => <Shell activeId={activeId} page={page?.()} /> });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/'] }) });
  const ui = render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { ...ui, nav: await screen.findByRole('navigation', { name: '主导航' }) };
}

/** A page with three icon tabs in the bar; the bar's Q / E click them. */
function TabsPage() {
  const [tab, setTab] = useState('a');
  return (
    <>
      <PageHeaderSlot
        tabs={
          <Tabs
            label="测试页签"
            keys={false}
            value={tab}
            onChange={setTab}
            tabs={[
              { id: 'a', label: '甲', icon: 'play' },
              { id: 'b', label: '乙', icon: 'look' },
              { id: 'c', label: '丙', icon: 'tune' },
            ]}
          />
        }
      />
      <input aria-label="测试输入" />
    </>
  );
}

describe('CommandBar', () => {
  beforeEach(() => stubMatchMedia());
  afterEach(() => {
    vi.unstubAllGlobals();
    window.location.hash = '';
  });

  it('lists every page but 主页 in the page menu, user pages first and developer pages only in 开发者模式', async () => {
    setDevMode(false);
    const { nav } = await mountCommandBar('overview');
    expect(within(nav).queryAllByRole('link')).toEqual([]);
    const trigger = within(nav).getByRole('button', { name: '每日简报' });
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    fireEvent.click(trigger);
    const items = within(screen.getByRole('menu', { name: '每日简报' })).getAllByRole('menuitem');
    const user = pageRoutes
      .filter((r) => r.id !== 'home' && r.id !== 'onboarding' && r.id !== 'settings' && r.nav !== false && !r.devOnly)
      .flatMap((r) => (r.id === 'character' ? [{ title: r.title, icon: r.icon }, { title: '舞蹈', icon: 'radio' }] : [{ title: r.title, icon: r.icon }]));
    expect(items.map((i) => i.querySelector('span:not([aria-hidden])')?.textContent)).toEqual(user.map((r) => r.title));
    // The pages in the order of 主页's left keys (角色、对话、记忆、任务), after 每日简报, then the game and 功能.
    expect(user.map((r) => r.title)).toEqual(['每日简报', '角色', '舞蹈', '对话', '记忆', '任务', '和角色打牌', '功能']);
    // Each page's own icon before its name.
    expect(items.map((i) => i.querySelector('svg')?.getAttribute('data-icon') ?? null)).toEqual(user.map((r) => r.icon ?? null));
    // 设置 has its gear at the bar's end, so the page list leaves it out.
    expect(items.some((i) => i.textContent?.includes('设置'))).toBe(false);
    fireEvent.click(items.find((i) => i.textContent?.startsWith('对话'))!);
    expect(window.location.hash).toMatch(/^#\/chat\?/);
    fireEvent.click(within(nav).getByRole('button', { name: '每日简报' }));
    fireEvent.click(within(screen.getByRole('menu')).getAllByRole('menuitem').find((i) => i.textContent === '舞蹈')!);
    expect(window.location.hash).toMatch(/^#\/character\?(.*&)?pane=mmd/);
    cleanup();

    setDevMode(true);
    const dev = await mountCommandBar('diag');
    fireEvent.click(within(dev.nav).getByRole('button', { name: '诊断' }));
    const all = within(screen.getByRole('menu')).getAllByRole('menuitem').map((i) => i.querySelector('span:not([aria-hidden])')?.textContent);
    expect(all.slice(0, user.length)).toEqual(user.map((r) => r.title));
    expect(all.slice(user.length)).toEqual(['诊断']);
    expect(all).not.toContain('运行记录');
    expect(screen.getByRole('menu').querySelectorAll('[role="separator"]')).toHaveLength(1);
  });

  it('names the page menu by the page alone and has the tabs, status and action slots that pages fill', async () => {
    const { nav, container } = await mountCommandBar('settings', () => (
      <>
        <PageHeaderSlot
          right={<span>已连接</span>}
          action={<button type="button">派发任务</button>}
          bottom={<span>3 段对话，6 个智能体会话</span>}
        />
        <TabsPage />
      </>
    ));
    expect(within(nav.querySelector('[data-slot="status"]') as HTMLElement).getByText('已连接')).toBeTruthy();
    expect(within(nav.querySelector('[data-slot="action"]') as HTMLElement).getByRole('button', { name: '派发任务' })).toBeTruthy();
    expect(within(nav.querySelector('[data-slot="tabs"]') as HTMLElement).getByRole('tablist', { name: '测试页签' })).toBeTruthy();
    const bottomBar = container.querySelector('[data-shell="bottom-bar"]') as HTMLElement;
    expect(within(bottomBar).getByText('3 段对话，6 个智能体会话')).toBeTruthy();
    // The selected tab shows its own name; the page menu does not repeat it.
    const menu = () => within(nav).getAllByRole('button').filter((b) => b.getAttribute('aria-haspopup') === 'menu');
    await waitFor(() => expect(menu().map((b) => b.textContent)).toEqual(['设置']));
    fireEvent.click(screen.getByRole('tab', { name: '乙' }));
    await waitFor(() => expect(menu().map((b) => b.textContent)).toEqual(['设置']));
    expect([...nav.querySelectorAll('kbd')].map((k) => k.textContent)).toEqual(['esc', 'Q', 'E']);
  });

  it('starts with 回主页 and goes home from it', async () => {
    const { nav } = await mountCommandBar('settings', () => <TabsPage />);
    const first = nav.querySelector<HTMLElement>('button, a, [tabindex]:not([tabindex="-1"])');
    const home = within(nav).getByRole('button', { name: '回主页' });
    expect(first).toBe(home);
    fireEvent.click(home);
    expect(window.location.hash).toMatch(/^#\/home\?/);
  });

  it('ends with the 设置 gear on every other page: ⌘, in its tip, opens 设置; 设置 itself has none', async () => {
    const { nav } = await mountCommandBar('tasks');
    const gear = [...nav.querySelectorAll<HTMLElement>('button')].at(-1)!;
    expect(gear.getAttribute('aria-label')).toBe('设置');
    expect(gear.getAttribute('title')).toBe('设置 ⌘,');
    expect(gear.getAttribute('aria-keyshortcuts')).toBe('Meta+,');
    expect(gear.getAttribute('data-icon')).toBe('settings');
    fireEvent.click(gear);
    expect(window.location.hash).toMatch(/^#\/settings\?/);
    cleanup();
    const on = await mountCommandBar('settings');
    expect(on.nav.querySelector('button[aria-label="设置"]')).toBeNull();
  });

  it('drops data-clip from a cut tab once a row that scrolls itself inside the tabs slot brings it into view', async () => {
    let shift = 0;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const box = (left: number, width: number) => ({ left, right: left + width, top: 0, bottom: 30, width, height: 30, x: left, y: 0 }) as DOMRect;
      if (this.dataset.slot === 'tabs') return box(0, 100);
      return this.dataset.x === undefined ? box(0, 0) : box(Number(this.dataset.x) - shift, 40);
    });
    await mountCommandBar('chat', () => (
      <PageHeaderSlot
        tabs={
          <div data-testid="row">
            {[0, 40, 80].map((x) => (
              <button key={x} type="button" role="tab" aria-selected={x === 0} data-x={x}>
                {x}
              </button>
            ))}
          </div>
        }
      />
    ));
    const last = screen.getByRole('tab', { name: '80' });
    await waitFor(() => expect(last.hasAttribute('data-clip')).toBe(true));
    shift = 40;
    fireEvent.scroll(screen.getByTestId('row'));
    expect(last.hasAttribute('data-clip')).toBe(false);
  });

  it('keeps leaning once the room it gives a starved readout ends the starving, until the bar is measured again', async () => {
    // The readout needs 100 px: the centred layout leaves it 50 (folded away), leaning leaves it 120.
    const observers: { cb: ResizeObserverCallback; on: Set<Element> }[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        o: { cb: ResizeObserverCallback; on: Set<Element> };
        constructor(cb: ResizeObserverCallback) {
          this.o = { cb, on: new Set() };
          observers.push(this.o);
        }
        observe(el: Element) {
          this.o.on.add(el);
        }
        disconnect() {}
      },
    );
    let centred = 50;
    const leaning = (el: HTMLElement) => !!el.closest('nav')?.hasAttribute('data-lean');
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.dataset.slot === 'status' ? (leaning(this) ? 120 : centred) : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.dataset.slot === 'status' ? 100 : 0;
    });
    // jsdom has no innerText; the cut slot's tooltip reads it.
    Object.defineProperty(HTMLElement.prototype, 'innerText', {
      configurable: true,
      get(this: HTMLElement) {
        return this.textContent ?? '';
      },
    });
    onTestFinished(() => {
      delete (HTMLElement.prototype as { innerText?: string }).innerText;
    });
    const { nav } = await mountCommandBar('settings', () => (
      <>
        <PageHeaderSlot right={<span>已连接 · 3 段对话</span>} />
        <TabsPage />
      </>
    ));
    const status = nav.querySelector('[data-slot="status"]')!;
    // A layout pass: only the readout's own size changed, the bar's did not.
    const relayout = () => act(() => observers.filter((o) => o.on.has(status)).forEach((o) => o.cb([], {} as ResizeObserver)));
    const seen: boolean[] = [];
    for (let i = 0; i < 6; i++) {
      relayout();
      seen.push(nav.hasAttribute('data-lean'));
    }
    expect(seen).toEqual([true, true, true, true, true, true]);
    // A wider window: the centred layout now fits the readout, so it centres again.
    centred = 110;
    act(() => observers.filter((o) => o.on.has(nav)).forEach((o) => o.cb([], {} as ResizeObserver)));
    relayout();
    relayout();
    expect(nav.hasAttribute('data-lean')).toBe(false);
  });

  it("steps through the page's own tabs on Q and E and wraps around, ignores inputs, and goes home on Esc and 回主页", async () => {
    await mountCommandBar('settings', () => <TabsPage />);
    const selected = () => screen.getAllByRole('tab').find((t) => t.getAttribute('aria-selected') === 'true')?.getAttribute('title');
    expect(selected()).toBe('甲');
    for (const expected of ['乙', '丙', '甲']) {
      fireEvent.keyDown(window, { key: 'e' });
      expect(selected()).toBe(expected);
    }
    for (const expected of ['丙', '乙', '甲']) {
      fireEvent.keyDown(window, { key: 'q' });
      expect(selected()).toBe(expected);
    }
    const input = screen.getByRole('textbox', { name: '测试输入' });
    input.focus();
    fireEvent.keyDown(input, { key: 'e' });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(selected()).toBe('甲');
    expect(window.location.hash).toBe('');
    input.blur();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(window.location.hash).toMatch(/^#\/home\?/);
    window.location.hash = '';
    fireEvent.click(screen.getByRole('button', { name: '回主页' }));
    expect(window.location.hash).toMatch(/^#\/home\?/);
  });
});

describe('CommandBar breadcrumbs', () => {
  beforeEach(() => stubMatchMedia());
  afterEach(() => {
    window.location.hash = '';
  });

  it('is asked for by 每日简报 and 记忆 alone', () => {
    expect(pageRoutes.filter((r) => r.bar === 'crumbs').map((r) => r.id).sort()).toEqual(['memory', 'overview']);
  });

  it('shows 主页 › the page › its selected tab and a back key on a page that asks for it, the tabs left to the page', async () => {
    const { nav } = await mountCommandBar('overview', () => (
      <>
        <PageHeaderSlot right={<span>10.29</span>} />
        <TabsPage />
      </>
    ));
    const trail = within(nav).getByRole('list', { name: '当前位置' });
    const steps = within(trail).getAllByRole('listitem');
    expect(within(steps[0]!).getByRole('button', { name: '主页' })).toBeTruthy();
    expect(within(steps[1]!).getByRole('button', { name: '每日简报' }).getAttribute('aria-haspopup')).toBe('menu');
    await waitFor(() => expect(within(trail).getAllByRole('listitem').at(-1)!.textContent).toBe('甲'));
    expect(within(trail).getAllByRole('listitem').at(-1)!.getAttribute('aria-current')).toBe('page');
    // The page's tabs are not in the bar; its readouts, 帮助 and 设置 are, and the back key ends it.
    expect(nav.querySelector('[role="tablist"]')).toBeNull();
    expect(within(nav.querySelector('[data-slot="status"]') as HTMLElement).getByText('10.29')).toBeTruthy();
    expect([...nav.querySelectorAll('button')].slice(-3).map((b) => b.getAttribute('aria-label'))).toEqual(['帮助', '设置', '回主页']);
    expect(nav.getAttribute('data-theme')).toBeNull();
    // Q / E still step through the page's own tabs, and the last step follows.
    fireEvent.keyDown(window, { key: 'e' });
    await waitFor(() => expect(within(trail).getAllByRole('listitem').at(-1)!.textContent).toBe('乙'));
    fireEvent.keyDown(window, { key: 'q' });
    fireEvent.keyDown(window, { key: 'q' });
    await waitFor(() => expect(within(trail).getAllByRole('listitem').at(-1)!.textContent).toBe('丙'));
    fireEvent.click(within(nav).getByRole('button', { name: '回主页' }));
    expect(window.location.hash).toMatch(/^#\/home\?/);
    window.location.hash = '';
    fireEvent.click(within(trail).getByRole('button', { name: '主页' }));
    expect(window.location.hash).toMatch(/^#\/home\?/);
    window.location.hash = '';
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(window.location.hash).toMatch(/^#\/home\?/);
  });

  it('keeps the tab bar on a page that does not ask for breadcrumbs', async () => {
    const { nav } = await mountCommandBar('tasks', () => <TabsPage />);
    expect(within(nav).queryByRole('list', { name: '当前位置' })).toBeNull();
    expect(within(nav.querySelector('[data-slot="tabs"]') as HTMLElement).getByRole('tablist', { name: '测试页签' })).toBeTruthy();
    expect(nav.getAttribute('data-theme')).toBe('dark');
    expect([...nav.querySelectorAll('button')].at(-1)!.getAttribute('aria-label')).toBe('设置');
  });
});

describe('NotFound', () => {
  afterEach(() => {
    window.location.hash = '';
  });

  it('offers 回到主页', () => {
    render(<NotFound />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('页面不存在');
    fireEvent.click(screen.getByRole('button', { name: /返回主页/ }));
    expect(window.location.hash).toMatch(/^#\/home\?/);
  });
});

describe('CmdPalette', () => {
  it('gives page items their shortcut and no English hint', () => {
    const pages = paletteItems('', visibleRoutes(true), undefined).filter((i) => i.group === '跳页');
    expect(pages.find((i) => i.label === '每日简报')?.shortcut).toBe('⌘1');
    expect(pages.find((i) => i.label === '设置')?.shortcut).toBe('⌘,');
    expect(pages.map((i) => i.label)).not.toContain('首次设置');
    for (const p of pages) expect(pageRoutes.map((r) => r.en)).not.toContain(p.hint);
    expect(pages.map((i) => i.label).indexOf('舞蹈')).toBe(pages.map((i) => i.label).indexOf('角色') + 1);
    const at = (label: string) => pages.map((i) => i.label).indexOf(label);
    expect([at('每日简报'), at('角色'), at('对话'), at('记忆'), at('任务'), at('设置')].every((n, i, a) => n >= 0 && (i === 0 || n > a[i - 1]!))).toBe(true);
    const mmd = paletteItems('mmd', visibleRoutes(true), undefined).filter((i) => i.group === '跳页');
    expect(mmd.map((i) => [i.label, i.run])).toEqual([['舞蹈', { kind: 'nav', target: { page: 'character', pane: 'mmd' } }]]);
  });

  it('heads each group with its count and shows shortcuts as key caps', () => {
    const client = createQueryClient();
    render(
      <QueryClientProvider client={client}>
        <CmdPalette routes={visibleRoutes(true)} onClose={() => {}} />
      </QueryClientProvider>,
    );
    const list = screen.getByRole('listbox');
    const heads = [...list.querySelectorAll('[data-group]')].map((h) => h.textContent);
    expect(heads[0]).toBe(`跳页[${pageRoutes.filter((r) => r.nav !== false).length + 1}]`);
    expect(heads.at(-1)).toMatch(/^动作\[\d+\]$/);
    const overview = within(list).getByRole('option', { name: /每日简报/ });
    expect(overview.querySelector('kbd')?.textContent).toBe('⌘1');
  });

  it('spells the shortcuts Ctrl in the palette and the page menu on the Windows shell', async () => {
    stubMatchMedia();
    window.agenticComplex = { ...createFakeBridge({ surface: 'main', still: true }), platform: 'windows' };
    try {
      render(
        <QueryClientProvider client={createQueryClient()}>
          <CmdPalette routes={visibleRoutes(true)} onClose={() => {}} />
        </QueryClientProvider>,
      );
      const list = screen.getByRole('listbox');
      expect(within(list).getByRole('option', { name: /每日简报/ }).querySelector('kbd')?.textContent).toBe('Ctrl+1');
      expect(list.textContent).not.toMatch(/[⌘⌃⌥⇧]/);
      cleanup();
      const { nav } = await mountCommandBar('overview');
      const gear = within(nav).getByRole('button', { name: '设置' });
      expect(gear.getAttribute('title')).toBe('设置 Ctrl+,');
      expect(gear.getAttribute('aria-keyshortcuts')).toBe('Control+,');
      fireEvent.click(within(nav).getByRole('button', { name: '每日简报' }));
      expect(screen.getByRole('menu').textContent).not.toMatch(/[⌘⌃⌥⇧]/);
    } finally {
      delete window.agenticComplex;
      vi.unstubAllGlobals();
    }
  });
});
