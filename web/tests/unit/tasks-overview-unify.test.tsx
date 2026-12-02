// 每日简报: a disabled star and the day pager say why they stop.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { ITEM_ORDER, type BriefDay } from '../../src/pages/overview/briefDay';
import { DetailTab } from '../../src/pages/overview/DetailTab';
import { OverviewPage } from '../../src/pages/overview/Page';
import { pluginsOn, pluginsReset } from './plugins';

const noop = async () => {};

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

describe('每日简报: shared components', () => {
  it('a star that cannot be added says why', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const day = (await bridge.agentd.request<BriefDay>('GET', '/brief/day?date=2026-11-20')).body!;
    const pins = ITEM_ORDER.slice(0, 6);
    render(<DetailTab day={day} pins={pins} onPins={noop} go={noop} links={{}} />);
    const star = screen.getAllByRole('button', { name: /^添加至总览：/ })[0]!;
    expect(star.getAttribute('aria-disabled')).toBe('true');
    expect(document.getElementById(star.getAttribute('aria-describedby')!)?.textContent).toMatch(/6/);
  });
});

describe('每日简报: the day pager says why it stops', () => {
  beforeEach(() => {
    pluginsReset();
    pluginsOn('daily_brief');
    Element.prototype.scrollIntoView = vi.fn();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    pluginsReset();
  });

  it('后一天 on today is disabled with a reason', async () => {
    const root = createRootRoute({ component: OverviewPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const next = await screen.findByRole('button', { name: '后一日' });
    await waitFor(() => expect(next.getAttribute('aria-disabled')).toBe('true'));
    expect(document.getElementById(next.getAttribute('aria-describedby')!)?.textContent).toContain('最新日期');
  });
});
