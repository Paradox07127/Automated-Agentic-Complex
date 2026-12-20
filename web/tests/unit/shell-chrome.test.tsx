import { useState, type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../../src/data/queryClient';
import { CommandBar } from '../../src/shell/CommandBar';
import { HeaderSlotContext } from '../../src/shell/headerSlot';
import { pageRoutes, useVisibleRoutes } from '../../src/shell/registry';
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
});
