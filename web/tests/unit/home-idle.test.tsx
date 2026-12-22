import { createElement, type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import { at } from '../../src/mock/fixtures/clock';
import { HomePage } from '../../src/pages/home/Page';
import { useOverview } from '../../src/pages/overview/useOverview';
import { prefetchIdle } from '../../src/shell/prefetch';
import { pluginsOn, pluginsReset } from './plugins';

// Renders of the watch's slabs and keys, counted where each one draws.
const renders = vi.hoisted(() => ({ slab: 0, key: 0 }));
vi.mock('../../src/ui/game/Slab', async (load) => {
  const m = await load<typeof import('../../src/ui/game/Slab')>();
  return { ...m, Slab: (p: Parameters<typeof m.Slab>[0]) => (renders.slab++, m.Slab(p)) };
});
vi.mock('../../src/ui/game/WatchKey', async (load) => {
  const m = await load<typeof import('../../src/ui/game/WatchKey')>();
  return { ...m, WatchKey: (p: Parameters<typeof m.WatchKey>[0]) => (renders.key++, m.WatchKey(p)) };
});

interface FakeAnimation {
  target: Element;
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
  id: string;
  playState: AnimationPlayState;
  effect: { getTiming: () => EffectTiming };
  finished: Promise<never>;
  currentTime: number | null;
  cancel: () => void;
}

/** Web Animations, which jsdom lacks, for the wallet clock's drawn rows only; the rest of the page sees none, as in jsdom.
 *  Each plays on and never finishes, as the clock's strip does when it is set again before its minute ends. */
function stubAnimate(): FakeAnimation[] {
  const made: FakeAnimation[] = [];
  vi.stubGlobal('Element', Element);
  Element.prototype.animate = function (this: Element, keyframes: Keyframe[], options: KeyframeAnimationOptions) {
    if (!this.closest('[data-g="wallet"] [aria-hidden="true"]')) return undefined as unknown as Animation;
    const a: FakeAnimation = {
      target: this,
      keyframes,
      options,
      id: options.id ?? '',
      playState: 'running',
      effect: { getTiming: () => ({ iterations: options.iterations ?? 1 }) },
      finished: new Promise<never>(() => undefined),
      currentTime: null,
      cancel: () => made.splice(made.indexOf(a), 1),
    };
    made.push(a);
    return a as unknown as Animation;
  } as Element['animate'];
  document.getAnimations = () => [...made] as unknown as Animation[];
  return made;
}

/** The delays of every setInterval the page arms. */
function intervals(): number[] {
  const delays: number[] = [];
  for (const host of new Set([globalThis, window])) {
    const real = host.setInterval.bind(host);
    vi.spyOn(host, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => {
      delays.push(ms ?? 0);
      return real(fn, ms);
    }) as typeof setInterval);
  }
  return delays;
}

/** Text a screen reader gets: the element's own less what it hides. */
function spoken(el: Element): string {
  const c = el.cloneNode(true) as Element;
  c.querySelectorAll('[aria-hidden="true"]').forEach((n) => n.remove());
  return c.textContent ?? '';
}

const paths: string[] = [];

beforeEach(() => {
  pluginsOn();
  localStorage.clear();
  window.location.hash = '';
  renders.slab = 0;
  renders.key = 0;
  paths.length = 0;
  const bridge = getBridge();
  const real = bridge.agentd.request.bind(bridge.agentd);
  vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
    paths.push(path.split('?')[0]!);
    return (await real(method, path, body)) as never;
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (Element.prototype as { animate?: unknown }).animate;
  delete (document as { getAnimations?: unknown }).getAnimations;
  document.documentElement.removeAttribute('data-reduce-motion');
  pluginsReset();
  localStorage.clear();
  window.location.hash = '';
});

/** The home page with every fake bridge read answered. */
async function mountHome(still: boolean) {
  const root = createRootRoute({ component: HomePage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=${still ? 1 : 0}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await act(() => vi.advanceTimersByTimeAsync(100));
}

/** A pointer over the banner holds its turning, which is its content and draws it again every 6 s. */
const holdBanner = () => fireEvent.pointerEnter(screen.getByRole('button', { name: /^(提醒|交付)：/ }));

const group = () => screen.getByRole('group', { name: '时钟' });
const clockOf = () => group().querySelector('time')!;
/** The rows of the live clock's strip, as drawn. */
const rows = () => [...group().querySelectorAll('[aria-hidden="true"] > span > span')].map((r) => r.textContent);

it('runs the wallet clock on the compositor: no once-a-second timer, no redraw of its slab, the strip set from the app clock', async () => {
  const anims = stubAnimate();
  const delays = intervals();
  await mountHome(false);
  expect(delays).not.toContain(1000);
  expect(anims.map((a) => [a.options.duration, a.options.easing, a.currentTime])).toEqual([[60_000, 'steps(60)', 10_000]]);
  expect(rows()).toHaveLength(61);
  expect([rows()[0], rows()[10], rows()[60]]).toEqual(['14:32:0010月29日 周四', '14:32:1010月29日 周四', '14:33:0010月29日 周四']);
  expect(spoken(group())).toBe('14:3210月29日 周四');
  expect(clockOf().dateTime).toBe(new Date(at(14, 32)).toISOString());
  holdBanner();
  const slabs = renders.slab;
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(renders.slab).toBe(slabs);
  // At the next minute the strip takes that minute's rows and starts again, and what a screen reader gets moves on.
  await act(() => vi.advanceTimersByTimeAsync(44_900));
  expect([rows()[0], rows()[60]]).toEqual(['14:33:0010月29日 周四', '14:34:0010月29日 周四']);
  expect(anims.map((a) => a.currentTime)).toEqual([0]);
  expect(spoken(group())).toBe('14:3310月29日 周四');
  expect(clockOf().dateTime).toBe(new Date(at(14, 33)).toISOString());
  expect(renders.slab).toBe(slabs);
});

it('loads the other pages ahead at the first idle moment while the wallet clock plays: the wait for clips to end leaves it out', async () => {
  const anims = stubAnimate();
  await mountHome(false);
  expect(anims).toHaveLength(1);
  const load = vi.fn(() => Promise.resolve());
  void prefetchIdle([load]);
  await act(() => vi.advanceTimersByTimeAsync(100));
  expect(load).toHaveBeenCalledOnce();
});

it('draws still digits with no animation under still=1', async () => {
  const anims = stubAnimate();
  await mountHome(true);
  expect(anims).toEqual([]);
  expect(clockOf().textContent).toBe('14:32:10');
});

it('keeps the clock going with 减少动效 on: its strip plays once a minute, so the global rule that plays loops once leaves it as it is', async () => {
  document.documentElement.setAttribute('data-reduce-motion', '');
  const anims = stubAnimate();
  await mountHome(false);
  expect(anims.map((a) => [a.options.duration, a.options.iterations ?? 1, a.options.fill])).toEqual([[60_000, 1, 'forwards']]);
});

it('draws no slab or key of the home page again while it sits idle with nothing changed', async () => {
  stubAnimate();
  await mountHome(false);
  holdBanner();
  const before = { ...renders };
  await act(() => vi.advanceTimersByTimeAsync(120_000));
  expect(renders).toEqual(before);
});

it('reads none of 每日简报’s conversations and turns while home sits idle with 每日简报 on; 每日简报 itself still reads them', async () => {
  await mountHome(true);
  await act(() => vi.advanceTimersByTimeAsync(180_000));
  const brief = (p: string) => /^\/(day\/segments|conversations|episodes)/.test(p);
  expect(paths.filter(brief)).toEqual([]);
  cleanup();
  const client = createQueryClient();
  renderHook(() => useOverview(null, null), { wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children) });
  await act(() => vi.advanceTimersByTimeAsync(100));
  // The brief no longer reads /day/segments or /episodes at all.
  expect(paths.filter(brief)).toEqual(expect.arrayContaining(['/conversations', expect.stringMatching(/^\/conversations\/[^/]+\/turns$/)]));
});
