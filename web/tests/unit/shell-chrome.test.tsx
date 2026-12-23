import { useState, type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../../src/data/queryClient';
import { CommandBar } from '../../src/shell/CommandBar';
import { HeaderSlotContext, PageHeaderSlot } from '../../src/shell/headerSlot';
import { pageRoutes, useVisibleRoutes } from '../../src/shell/registry';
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
