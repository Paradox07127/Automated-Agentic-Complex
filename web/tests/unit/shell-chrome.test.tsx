import { useState, type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../../src/data/queryClient';
import { CommandBar } from '../../src/shell/CommandBar';
import { HeaderSlotContext, PageHeaderSlot } from '../../src/shell/headerSlot';
import { pageRoutes, useVisibleRoutes } from '../../src/shell/registry';
import { Tabs, TimeField } from '../../src/ui';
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
      <div ref={setBottom} data-shell="bottom-bar" data-slot="bottom" />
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

describe('CommandBar', () => {
  beforeEach(() => stubMatchMedia());
  afterEach(() => {
    vi.unstubAllGlobals();
    window.location.hash = '';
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

  it('keeps the page on Esc in a time field with nothing being set', async () => {
    await mountCommandBar('features', () => <TimeField label="结束" value={7 * 60} onChange={() => {}} />);
    const h = screen.getByRole('spinbutton', { name: '结束 时' });
    h.focus();
    fireEvent.keyDown(h, { key: 'Escape' });
    expect(window.location.hash).toBe('');
  });

  it('stops Q and E at either end of the first-time setup steps instead of jumping to the other end', async () => {
    const onChange = vi.fn();
    const steps = ['角色', '对话', '声音', '完成'].map((label, i) => ({ id: String(i + 1), label, icon: 'user' as const }));
    const guide = (value: string) => () => <PageHeaderSlot tabs={<Tabs variant="steps" value={value} onChange={onChange} tabs={steps} />} />;
    await mountCommandBar('onboarding', guide('1'));
    fireEvent.keyDown(document.body, { key: 'q' });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: 'e' });
    expect(onChange).toHaveBeenLastCalledWith('2');
    cleanup();
    onChange.mockClear();
    await mountCommandBar('onboarding', guide('4'));
    fireEvent.keyDown(document.body, { key: 'e' });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: 'q' });
    expect(onChange).toHaveBeenLastCalledWith('3');
  });

  // keys={false}: only the command bar answers Q / E, not the tab row's own listener.
  const barTabs = (onChange: (id: string) => void, field?: ReactNode) => () => (
    <>
      <PageHeaderSlot tabs={<Tabs keys={false} value="2" onChange={onChange} tabs={['一', '二', '三'].map((label, i) => ({ id: String(i + 1), label }))} />} />
      {field}
    </>
  );

  it('leaves the tab alone when Q or E is typed into a field', async () => {
    const onChange = vi.fn();
    await mountCommandBar('tasks', barTabs(onChange, <input aria-label="搜索" />));
    const field = screen.getByRole('textbox', { name: '搜索' });
    field.focus();
    fireEvent.keyDown(field, { key: 'q' });
    fireEvent.keyDown(field, { key: 'e' });
    expect(onChange).not.toHaveBeenCalled();
    field.blur();
    fireEvent.keyDown(document.body, { key: 'e' });
    expect(onChange).toHaveBeenLastCalledWith('3');
  });

  it('leaves the tab alone on Shift+Q and Shift+E', async () => {
    const onChange = vi.fn();
    await mountCommandBar('tasks', barTabs(onChange));
    fireEvent.keyDown(document.body, { key: 'Q', shiftKey: true });
    fireEvent.keyDown(document.body, { key: 'E', shiftKey: true });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: 'q' });
    expect(onChange).toHaveBeenLastCalledWith('1');
  });

  /** As in English: the plate keeps 13 px ends, the arrow over its end is 24 px wide, and a cut tab is hidden whole. A
   *  plate `room` px wide holds three 100 px tabs 1 px apart: 328 px of tabs and ends. Returns the undo. */
  function stubPlate(room: number) {
    const sheet = document.createElement('style');
    sheet.textContent = '[data-slot="tabs"] { padding-left: 13px } [data-dir] { width: 24px } [data-clip] { visibility: hidden }';
    document.head.append(sheet);
    const isPlate = (el: Element) => el instanceof HTMLElement && el.dataset.slot === 'tabs';
    const width = (_plate: Element) => room;
    let scroll = 0;
    const scrollLeft = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollLeft')!;
    Object.defineProperty(Element.prototype, 'scrollLeft', {
      configurable: true,
      get(this: Element) {
        return isPlate(this) ? Math.max(0, Math.min(scroll, 328 - width(this))) : 0;
      },
      set(this: Element, v: number) {
        if (isPlate(this)) scroll = Math.max(0, Math.min(v, 328 - width(this)));
      },
    });
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
      return isPlate(this) ? width(this) : 0;
    });
    vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(function (this: Element) {
      return isPlate(this) ? 328 : 0;
    });
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const plate = document.querySelector('[data-slot="tabs"]')!;
      const i = [...plate.querySelectorAll('[role="tab"]')].indexOf(this);
      const [left, w] = isPlate(this) ? [0, width(this)] : i >= 0 ? [13 + i * 101 - plate.scrollLeft, 100] : [0, 0];
      return { left, right: left + w, top: 0, bottom: 40, width: w, height: 40, x: left, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    return () => {
      Object.defineProperty(Element.prototype, 'scrollLeft', scrollLeft);
      sheet.remove();
    };
  }
  const threeTabs = (value: string) => () => (
    <PageHeaderSlot tabs={<Tabs keys={false} value={value} onChange={() => {}} tabs={['一', '二', '三'].map((label, i) => ({ id: String(i + 1), label }))} />} />
  );

  it('moves a scroll arrow in over the blank a hidden cut tab leaves and clips the plate there, leaving its width and scroll alone', async () => {
    const undo = stubPlate(260);
    try {
      await mountCommandBar('tasks', threeTabs('3'));
      const prev = document.querySelector<HTMLElement>('[data-dir="prev"]')!;
      const next = document.querySelector<HTMLElement>('[data-dir="next"]')!;
      await waitFor(() => expect(prev.hidden).toBe(false));
      const plate = document.querySelector<HTMLElement>('[data-slot="tabs"]')!;
      const [first] = document.querySelectorAll('[role="tab"]');
      expect(first!.hasAttribute('data-clip')).toBe(true);
      // Scrolled to the end (68 px), the hidden first tab ends at 45: the 24 px arrow moves 21 px, a cell gap before the second tab.
      expect(prev.style.transform).toBe('translateX(21px)');
      expect(next.style.transform).toBe('');
      expect(plate.style.clipPath).toBe('inset(0px 0px 0px 21px)');
      expect(plate.scrollLeft).toBe(68);
      expect(plate.style.maxWidth).toBe('');
      // Back at the start the hidden third tab starts at 215, 21 px short of the next arrow's room.
      plate.scrollLeft = 0;
      fireEvent.scroll(plate);
      expect(prev.style.transform).toBe('');
      expect(next.style.transform).toBe('translateX(-21px)');
      expect(plate.style.clipPath).toBe('inset(0px 21px 0px 0px)');
      expect(plate.scrollLeft).toBe(0);
      expect(plate.style.maxWidth).toBe('');
    } finally {
      undo();
    }
  });

  it('measures the status readouts again for a new readout, not for each change of a readout\'s words', async () => {
    let setN: (n: number) => void = () => {};
    function Readout() {
      const [n, set] = useState(1);
      setN = set;
      return <PageHeaderSlot right={<span>{n} 条</span>} />;
    }
    await mountCommandBar('tasks', () => <Readout />);
    const slot = document.querySelector<HTMLElement>('[data-slot="status"]')!;
    await waitFor(() => expect(slot.textContent).toBe('1 条'));
    const measured = vi.spyOn(slot, 'scrollWidth', 'get');
    await act(async () => setN(2));
    expect(slot.textContent).toBe('2 条');
    expect(measured).not.toHaveBeenCalled();
  });
});
