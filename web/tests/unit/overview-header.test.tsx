// 每日简报's linked episode and session summary: closing one drops it from the address, and the header's date follows.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import memorySessionsSchema from '../../../protocol/C6-agentd-api/schemas/memory-sessions.json';
import { getBridge } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import { dayKey } from '../../src/domain';
import { clock } from '../../src/pages/overview/load';
import { OverviewPage } from '../../src/pages/overview/Page';
import { shift } from '../../src/pages/overview/stats';
import { pluginsOn, pluginsReset } from './plugins';

const memorySessions = memorySessionsSchema.examples[0]!;

beforeEach(() => {
  pluginsReset();
  pluginsOn('daily_brief');
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  pluginsReset();
});

function mount(search: string, still = true) {
  const root = createRootRoute({ component: OverviewPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=${still ? 1 : 0}${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

/** agentd keeps 7 days of history and answers every day's /memory/sessions with the fixture's sessions; returns the paths read. */
function keptSevenDays() {
  const bridge = getBridge();
  const real = bridge.agentd.request.bind(bridge.agentd);
  const paths: string[] = [];
  vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
    paths.push(path);
    if (path.startsWith('/memory/sessions')) return { status: 200, body: { day: memorySessions.day, sessions: memorySessions.sessions } } as never;
    const r = await real(method, path, body);
    if (path.startsWith('/character/runtime')) (r.body as { history_retention: string }).history_retention = '7d';
    return r as never;
  });
  return paths;
}

describe('a linked episode', () => {
  it('closing it drops ep from the address, so a step to another day does not open it again', async () => {
    pluginsOn();
    const router = mount('&ep=ep-1');
    const sheet = await screen.findByRole('dialog', undefined, { timeout: 3000 });
    fireEvent.click(within(sheet).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(new URLSearchParams(router.state.location.searchStr).has('ep')).toBe(false));
    // The header's day keys are drawn in the shell's slot, which this mount has not; they change the address the same way.
    const day = shift(dayKey(clock()), -1);
    await act(() => router.navigate({ to: '/', search: (prev: Record<string, unknown>) => ({ ...prev, date: day }), replace: true }));
    await waitFor(() => expect(document.querySelector('[data-date]')?.getAttribute('data-date')).toBe(day));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('a linked session summary', () => {
  const id = memorySessions.sessions[0]!.id;

  it('opens on its day past the retention; closing it drops sum from the address and the date returns inside the retention', async () => {
    pluginsOn();
    keptSevenDays();
    const today = dayKey(clock());
    const old = shift(today, -20);
    const router = mount(`&date=${old}&sum=${id}`);
    const sheet = await screen.findByRole('dialog', undefined, { timeout: 3000 });
    expect(document.querySelector('[data-date]')?.getAttribute('data-date')).toBe(old);
    fireEvent.click(within(sheet).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(new URLSearchParams(router.state.location.searchStr).has('sum')).toBe(false));
    await waitFor(() => expect(document.querySelector('[data-date]')?.getAttribute('data-date')).toBe(today));
  });
});

describe('the clock', () => {
  it('ticks by the second only while an approval runs out by the second, not for a review that waits', async () => {
    pluginsOn();
    const bridge = getBridge();
    const real = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
      const r = await real(method, path, body);
      if (path.startsWith('/agent/snapshot')) {
        const s = r.body as { approvals?: { approvals: unknown[] }; interactions?: { requests: unknown[] } };
        if (s.approvals) s.approvals.approvals = [];
        if (s.interactions) s.interactions.requests = [];
      }
      return r as never;
    });
    const tick = vi.spyOn(window, 'setInterval');
    mount('', false);
    await screen.findAllByText('等你复核', undefined, { timeout: 3000 });
    const steps = () => tick.mock.calls.map((c) => c[1]);
    await waitFor(() => expect(steps()).toContain(60_000));
    expect(steps()).not.toContain(1000);
  });
});
