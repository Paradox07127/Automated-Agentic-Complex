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
import { setPlugins } from '../../src/shell/plugins';
import { Tabs } from '../../src/ui';
import { stubMatchMedia } from './mediaStub';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

/** The shell's slots around the command bar, as Layout wires them; `page` fills them through PageHeaderSlot. */
function Shell({ activeId, page, onSearch = () => {} }: { activeId: string; page?: ReactNode; onSearch?: () => void }) {
  const [tabs, setTabs] = useState<HTMLDivElement | null>(null);
  const [right, setRight] = useState<HTMLDivElement | null>(null);
  const [action, setAction] = useState<HTMLDivElement | null>(null);
  const [bottom, setBottom] = useState<HTMLDivElement | null>(null);
  const route = pageRoutes.find((r) => r.id === activeId);
  const title = route?.title ?? '';
  return (
    <HeaderSlotContext.Provider value={{ tabs, right, action, bottom }}>
      <CommandBar routes={useVisibleRoutes()} activeId={activeId} title={title} tabsRef={setTabs} rightRef={setRight} actionRef={setAction} onSearch={onSearch} />
      <div ref={setBottom} data-shell="bottom-bar" data-slot="bottom" data-theme="dark" />
      {page}
    </HeaderSlotContext.Provider>
  );
}

async function mountCommandBar(activeId: string, page?: () => ReactNode, onSearch?: () => void) {
  const root = createRootRoute({ component: () => <Shell activeId={activeId} page={page?.()} {...(onSearch ? { onSearch } : {})} /> });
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

  it('lists search, 主页, every page and 设置, each with its icon and what it is for, the open page marked, developer pages only in 开发者模式', async () => {
    setDevMode(false);
    const opened = vi.fn();
    const { nav } = await mountCommandBar('overview', undefined, opened);
    expect(within(nav).queryAllByRole('link')).toEqual([]);
    const trigger = within(nav).getByRole('button', { name: '每日简报' });
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    // 每日简报's top is a path: the page's own icon, as on 主页's key, then its name.
    expect(nav.querySelector('svg[data-icon="sun"]')?.compareDocumentPosition(trigger)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    fireEvent.click(trigger);
    const items = within(screen.getByRole('menu', { name: '每日简报' })).getAllByRole('menuitem');
    const route = (id: string) => pageRoutes.find((r) => r.id === id)!;
    const user = pageRoutes
      .filter((r) => r.id !== 'home' && r.id !== 'onboarding' && r.id !== 'settings' && r.nav !== false && !r.devOnly)
      .flatMap((r) => (r.id === 'character' ? [{ title: r.title, icon: r.icon }, { title: '舞蹈', icon: 'radio' }] : [{ title: r.title, icon: r.icon }]));
    const listed = [{ title: '搜索全部', icon: 'search' }, { title: '主页', icon: route('home').icon }, ...user, { title: '设置', icon: route('settings').icon }];
    expect(items.map((i) => i.querySelector('span:not([aria-hidden])')?.textContent)).toEqual(listed.map((r) => r.title));
    // The pages in the order of 主页's left keys (角色、对话、记忆、任务), after 每日简报, then the game and 功能.
    expect(user.map((r) => r.title)).toEqual(['每日简报', '角色', '舞蹈', '对话', '记忆', '任务', '功能']);
    expect(items.map((i) => i.querySelector('svg')?.getAttribute('data-icon') ?? null)).toEqual(listed.map((r) => r.icon ?? null));
    // Every row says what it is for; the open page's row is marked.
    for (const i of items) expect(i.querySelector('[data-desc]')?.textContent?.length).toBeGreaterThan(2);
    expect(items.filter((i) => i.hasAttribute('aria-current')).map((i) => i.querySelector('span:not([aria-hidden])')?.textContent)).toEqual(['每日简报']);
    // Search opens the palette; it is the one row with a key.
    expect(items[0]!.querySelector('kbd')?.textContent).toBe('⌘K');
    fireEvent.click(items[0]!);
    expect(opened).toHaveBeenCalledTimes(1);
    const pick = (name: string) => {
      fireEvent.click(within(nav).getByRole('button', { name: '每日简报' }));
      fireEvent.click(within(screen.getByRole('menu')).getAllByRole('menuitem').find((i) => i.querySelector('span:not([aria-hidden])')?.textContent === name)!);
    };
    pick('对话');
    expect(window.location.hash).toMatch(/^#\/chat\?/);
    pick('舞蹈');
    expect(window.location.hash).toMatch(/^#\/character\?(.*&)?pane=mmd/);
    pick('主页');
    expect(window.location.hash).toMatch(/^#\/home\?/);
    pick('设置');
    expect(window.location.hash).toMatch(/^#\/settings\?/);
  });

  it('lists developer pages after the rest, only in 开发者模式', async () => {
    setDevMode(true);
    const dev = await mountCommandBar('diag');
    fireEvent.click(within(dev.nav).getByRole('button', { name: '诊断' }));
    const all = within(screen.getByRole('menu')).getAllByRole('menuitem').map((i) => i.querySelector('span:not([aria-hidden])')?.textContent);
    expect(all.at(-2)).toBe('设置');
    expect(all.at(-1)).toBe('诊断');
    expect(all).not.toContain('运行记录');
    expect(screen.getByRole('menu').querySelectorAll('[role="separator"]')).toHaveLength(3);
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
    // Q / E and Esc are not drawn as key caps.
    expect(nav.querySelectorAll('kbd')).toHaveLength(0);
  });

  it('starts with the game round back key, which goes up a level to 主页, and has no other back or close key', async () => {
    const { nav } = await mountCommandBar('settings', () => <TabsPage />);
    const first = nav.querySelector<HTMLElement>('button, a, [tabindex]:not([tabindex="-1"])');
    const back = within(nav).getByRole('button', { name: '回主页' });
    expect(first).toBe(back);
    expect(back.getAttribute('data-stub')).toBe('RoundKey');
    expect(back.getAttribute('data-kind')).toBe('back');
    expect(back.getAttribute('data-size')).toBe('40');
    // The page's name follows it and opens the page list.
    const buttons = [...nav.querySelectorAll<HTMLElement>('button:not([tabindex="-1"])')];
    expect(buttons[1]!.getAttribute('aria-haspopup')).toBe('menu');
    expect(buttons[1]!.textContent).toBe('设置');
    expect(within(nav).getAllByRole('button', { name: /回主页|返回|关闭/ })).toEqual([back]);
    fireEvent.click(back);
    expect(window.location.hash).toMatch(/^#\/home\?/);
  });

  it('goes up to the level the page registered, on the back key and on Esc, and to 主页 once the page drops it', async () => {
    const up = vi.fn();
    function Pane({ inner }: { inner: boolean }) {
      return <PageHeaderSlot {...(inner ? { up: { label: '总览', go: up } } : {})} />;
    }
    function Page() {
      const [inner, setInner] = useState(true);
      return (
        <>
          <Pane inner={inner} />
          <button type="button" onClick={() => setInner(false)}>
            回到总览
          </button>
        </>
      );
    }
    const { nav } = await mountCommandBar('character', () => <Page />);
    const back = within(nav).getByRole('button', { name: '返回总览' });
    expect(back.getAttribute('title')).toBe('返回总览');
    fireEvent.click(back);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(up).toHaveBeenCalledTimes(2);
    expect(window.location.hash).toBe('');
    fireEvent.click(screen.getByRole('button', { name: '回到总览' }));
    fireEvent.click(await within(nav).findByRole('button', { name: '回主页' }));
    expect(up).toHaveBeenCalledTimes(2);
    expect(window.location.hash).toMatch(/^#\/home\?/);
  });

  it('greys a page whose plug-in is off in the page list with the 功能 switch to turn on, and still opens it', async () => {
    setPlugins({ 'plugins.daily_brief': false });
    onTestFinished(() => setPlugins({}));
    const { nav } = await mountCommandBar('tasks');
    fireEvent.click(within(nav).getByRole('button', { name: '任务' }));
    const brief = within(screen.getByRole('menu')).getAllByRole('menuitem').find((i) => i.textContent?.startsWith('每日简报'))!;
    expect(brief.hasAttribute('data-off')).toBe(true);
    // Its description line shows the reason, so it is not read a second time.
    expect(brief.getAttribute('aria-description')).toBeNull();
    expect(brief.querySelector('[data-desc]')?.textContent).toBe('已关闭：请在「功能」开启「每日简报」');
    fireEvent.click(brief);
    expect(window.location.hash).toMatch(/^#\/overview\?/);
  });

  it('closes the open page list on Esc before Esc leaves the page', async () => {
    const { nav } = await mountCommandBar('tasks');
    fireEvent.click(within(nav).getByRole('button', { name: '任务' }));
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(window.location.hash).toBe('');
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(window.location.hash).toMatch(/^#\/home\?/);
  });

  it("puts the game's icon left of the title where the page's screen has one: 角色's dossier mark, 记忆's file mark, 每日简报's book", async () => {
    for (const [id, glyph] of [['character', 'charinfo_icon'], ['memory', 'narrate'], ['overview', 'adventurebook_icon'], ['tasks', null]] as const) {
      const { nav } = await mountCommandBar(id);
      const icon = nav.querySelector('[data-stub="KitGlyph"]:not([data-name="deco_assembly07"])');
      expect([id, icon?.getAttribute('data-name') ?? null]).toEqual([id, glyph]);
      // The game's icon stands in for the line icon, not beside it.
      if (glyph) expect(icon!.parentElement!.querySelectorAll(':scope > svg')).toHaveLength(0);
      cleanup();
    }
  });

  it('draws the tick over a page mark (// 任务) and over no other title', async () => {
    for (const [id, tick] of [['tasks', true], ['settings', true], ['memory', false], ['character', false]] as const) {
      const { nav } = await mountCommandBar(id);
      expect([id, !!nav.querySelector('[data-stub="KitGlyph"][data-name="deco_assembly07"]')]).toEqual([id, tick]);
      cleanup();
    }
  });

  it('names 首次设置 plainly, without the page list', async () => {
    const { nav } = await mountCommandBar('onboarding');
    expect(within(nav).getByText('首次设置')).toBeTruthy();
    expect(nav.querySelector('[aria-haspopup="menu"]')).toBeNull();
  });

  it("ends with 帮助 only where the page's screen has it, and has no 设置 gear", async () => {
    for (const [id, help] of [['tasks', true], ['chat', true], ['features', true], ['settings', false], ['memory', false], ['overview', false], ['character', false], ['onboarding', false]] as const) {
      const { nav } = await mountCommandBar(id);
      const last = [...nav.querySelectorAll<HTMLElement>('button:not([tabindex="-1"])')].at(-1)!;
      expect([id, last.getAttribute('aria-label') === '帮助']).toEqual([id, help]);
      expect(nav.querySelector('button[aria-label="设置"]')).toBeNull();
      cleanup();
    }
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

  it("steps through the page's own tabs on Q and E and wraps around, ignores inputs, and goes up a level on Esc as on the back key", async () => {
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

/** 每日简报's and 记忆's way: the page draws its own tabs under `data-page-tabs`, not in the bar. */
function OwnTabsPage() {
  const [tab, setTab] = useState('a');
  return (
    <>
      <PageHeaderSlot right={<span>10.29</span>} />
      <nav data-page-tabs="">
        <Tabs
          label="页内页签"
          keys={false}
          value={tab}
          onChange={setTab}
          tabs={[
            { id: 'a', label: '甲', icon: 'play' },
            { id: 'b', label: '乙', icon: 'look' },
            { id: 'c', label: '丙', icon: 'tune' },
          ]}
        />
      </nav>
    </>
  );
}

describe('CommandBar on 每日简报 and 记忆', () => {
  beforeEach(() => stubMatchMedia());
  afterEach(() => {
    window.location.hash = '';
  });

  it("gives both a path on the page's own ground: the back key, the page list on the name, then only its own tools", async () => {
    expect(pageRoutes.filter((r) => 'bar' in r).map((r) => r.id)).toEqual([]);
    for (const id of ['overview', 'memory']) {
      const { nav } = await mountCommandBar(id, () => <OwnTabsPage />);
      expect(nav.getAttribute('data-theme')).toBeNull();
      expect(nav.getAttribute('data-look')).toBe('path');
      expect(within(nav).queryByRole('list')).toBeNull();
      const buttons = [...nav.querySelectorAll<HTMLElement>('button:not([tabindex="-1"])')];
      expect(buttons[0]!.getAttribute('data-stub')).toBe('RoundKey');
      expect(buttons[0]!.getAttribute('data-size')).toBe('32');
      expect(buttons[1]!.getAttribute('aria-haspopup')).toBe('menu');
      expect(buttons.slice(2).map((b) => b.getAttribute('aria-label'))).toEqual([]);
      expect(within(nav.querySelector('[data-slot="status"]') as HTMLElement).getByText('10.29')).toBeTruthy();
      cleanup();
    }
  });

  it("steps through the tabs the page draws itself on Q and E, and goes up a level on Esc", async () => {
    await mountCommandBar('overview', () => <OwnTabsPage />);
    const selected = () => screen.getAllByRole('tab').find((t) => t.getAttribute('aria-selected') === 'true')?.getAttribute('title');
    fireEvent.keyDown(window, { key: 'e' });
    expect(selected()).toBe('乙');
    fireEvent.keyDown(window, { key: 'q' });
    fireEvent.keyDown(window, { key: 'q' });
    expect(selected()).toBe('丙');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(window.location.hash).toMatch(/^#\/home\?/);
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
    const pages = paletteItems('', visibleRoutes(true), undefined).filter((i) => i.group === '页面');
    expect(pages.find((i) => i.label === '每日简报')?.shortcut).toBe('⌘1');
    expect(pages.find((i) => i.label === '设置')?.shortcut).toBe('⌘,');
    expect(pages.map((i) => i.label)).not.toContain('首次设置');
    for (const p of pages) expect(pageRoutes.map((r) => r.en)).not.toContain(p.hint);
    expect(pages.map((i) => i.label).indexOf('舞蹈')).toBe(pages.map((i) => i.label).indexOf('角色') + 1);
    const at = (label: string) => pages.map((i) => i.label).indexOf(label);
    expect([at('每日简报'), at('角色'), at('对话'), at('记忆'), at('任务'), at('设置')].every((n, i, a) => n >= 0 && (i === 0 || n > a[i - 1]!))).toBe(true);
    const mmd = paletteItems('mmd', visibleRoutes(true), undefined).filter((i) => i.group === '页面');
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
    expect(heads[0]).toBe(`页面[${pageRoutes.filter((r) => r.nav !== false).length + 1}]`);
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
      fireEvent.click(within(nav).getByRole('button', { name: '每日简报' }));
      expect(screen.getByRole('menu').textContent).not.toMatch(/[⌘⌃⌥⇧]/);
    } finally {
      delete window.agenticComplex;
      vi.unstubAllGlobals();
    }
  });
});
