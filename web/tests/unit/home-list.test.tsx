import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge, type DesktopState } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import { HomePage } from '../../src/pages/home/Page';
import { setDevMode } from '../../src/shell/devMode';
import { pluginsOn, pluginsReset } from './plugins';

beforeEach(() => {
  localStorage.clear();
  window.location.hash = '';
  pluginsOn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  pluginsReset();
  localStorage.clear();
  window.location.hash = '';
});

function mount() {
  const root = createRootRoute({ component: HomePage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return screen.findByRole('group', { name: '工具' });
}

const slot = (b: HTMLElement) => b.closest<HTMLElement>('[data-stub="WatchKey"]')!;
const top = (b: HTMLElement) => parseFloat(slot(b).style.top);
const key = (list: HTMLElement, name: string) => within(list).getByRole('button', { name });
const query = () => new URLSearchParams(window.location.hash.split('?')[1]);

describe('home right list', () => {
  // Reduced motion: no fling or spring, so each step lands at once.
  beforeEach(() => document.body.setAttribute('data-reduce-motion', ''));
  afterEach(() => document.body.removeAttribute('data-reduce-motion'));

  it('scrolls by a drag and lets the click it ends in through to nothing', async () => {
    const list = await mount();
    const first = key(list, '定时');
    const rest = top(first);
    fireEvent.pointerDown(first, { button: 0, clientY: 300 });
    fireEvent.pointerMove(window, { clientY: 290 });
    fireEvent.pointerMove(window, { clientY: 240 });
    fireEvent.pointerUp(window, { clientY: 240 });
    expect(top(first)).toBeLessThan(rest);
    fireEvent.click(first);
    expect(window.location.hash).toBe('');
    fireEvent.click(first);
    expect(query().get('tab')).toBe('sched');
  });
});

describe('home right list keys', () => {
  it('has no key for a feature that is off, and has it once the feature is on', async () => {
    pluginsReset();
    setDevMode(false);
    const list = await mount();
    expect(within(list).queryByRole('button', { name: '回顾' })).toBeNull();
    act(() => pluginsOn());
    fireEvent.click(key(list, '回顾'));
    expect(query().get('view')).toBe('activity');
  });

  it('ends 免打扰 and 协作 while they run', async () => {
    vi.spyOn(getBridge().desktop, 'onState').mockImplementation((f) => {
      f({ quiet: true, live: { on: true, phase: 'live' } } as unknown as DesktopState);
      return () => {};
    });
    const action = vi.spyOn(getBridge().desktop, 'action').mockResolvedValue(undefined as never);
    const list = await mount();
    key(list, '结束免打扰');
    fireEvent.click(key(list, '结束协作'));
    expect(action).toHaveBeenCalledWith('collaborate', 'stop');
  });
});
