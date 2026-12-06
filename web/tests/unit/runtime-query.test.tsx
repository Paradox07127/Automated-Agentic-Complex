import type { ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBridge, type StreamEvent } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import { refreshRuntime, RUNTIME_KEY, useRuntimePublic } from '../../src/data/runtime';
import type { WireRuntimePublic } from '../../src/domain';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function spyRequests() {
  const bridge = getBridge();
  const real = bridge.agentd.request.bind(bridge.agentd);
  return vi.spyOn(bridge.agentd, 'request').mockImplementation((method, path, body) => real(method, path, body));
}

const paths = (spy: ReturnType<typeof spyRequests>) => spy.mock.calls.map(([method, path]) => `${method} ${path}`);

describe('shared /character/runtime entry', () => {
  it('refreshRuntime requests ?refresh=1 and writes the reply into [runtime]', async () => {
    const spy = spyRequests();
    const qc = createQueryClient();
    const stale = { ready: false } as WireRuntimePublic;
    qc.setQueryData(RUNTIME_KEY, stale);
    const r = await refreshRuntime(qc);
    expect(paths(spy)).toEqual(['GET /character/runtime?refresh=1']);
    expect(Array.isArray(r.available_backends)).toBe(true);
    expect(qc.getQueryData(RUNTIME_KEY)).toEqual(r);
  });

  it('every reader shares one request, and a refresh reaches them all', async () => {
    const spy = spyRequests();
    const qc = createQueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
    const hook = renderHook(() => [useRuntimePublic(), useRuntimePublic({ select: (w) => w.ready })] as const, { wrapper });
    await waitFor(() => expect(hook.result.current[0].data).toBeDefined());
    expect(paths(spy)).toEqual(['GET /character/runtime']);
    const r = await refreshRuntime(qc);
    await waitFor(() => expect(hook.result.current[0].data).toEqual(r));
    expect(hook.result.current[1].data).toBe(r.ready);
  });

  it('a poll still in flight when a refresh answers does not write its older reply back', async () => {
    const bridge = getBridge();
    const real = bridge.agentd.request.bind(bridge.agentd);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const before = { ready: false, available_backends: [] } as unknown as WireRuntimePublic;
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) =>
      path === '/character/runtime' ? (await held, { status: 200, body: before }) : real(method, path, body),
    );
    const qc = createQueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
    const hook = renderHook(() => useRuntimePublic(), { wrapper });
    await waitFor(() => expect(hook.result.current.fetchStatus).toBe('fetching'));
    const r = await refreshRuntime(qc);
    release();
    await waitFor(() => expect(hook.result.current.fetchStatus).toBe('idle'));
    expect(qc.getQueryData(RUNTIME_KEY)).toEqual(r);
  });
});

describe('the runtime notice on /feed', () => {
  afterEach(() => vi.useRealTimers());

  /** The feed's subscribers, held by the test instead of the fake bridge's scripted stream. */
  function holdFeed() {
    const subs = new Set<{ onEvent: (e: StreamEvent) => void; onReload: () => void }>();
    vi.spyOn(getBridge().feed, 'subscribe').mockImplementation((onEvent, onReload) => {
      const s = { onEvent, onReload };
      subs.add(s);
      return () => subs.delete(s);
    });
    return {
      subs,
      notice: (revision: number) => subs.forEach((s) => s.onEvent({ event: 'runtime', id: null, data: JSON.stringify({ seq: 9, revision }) })),
      reload: () => subs.forEach((s) => s.onReload()),
    };
  }

  function readers(qc = createQueryClient()) {
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
    return renderHook(() => [useRuntimePublic(), useRuntimePublic({ select: (w) => w.ready })] as const, { wrapper });
  }

  const reads = (spy: ReturnType<typeof spyRequests>) => paths(spy).filter((p) => p === 'GET /character/runtime').length;

  it('a newer revision refetches the entry once, however many readers there are; an older or equal one does not', async () => {
    const feed = holdFeed();
    const spy = spyRequests();
    const hook = readers();
    await waitFor(() => expect(hook.result.current[0].isSuccess).toBe(true));
    expect(feed.subs.size).toBe(1);
    expect(reads(spy)).toBe(1);
    feed.notice(3);
    await waitFor(() => expect(reads(spy)).toBe(2));
    feed.notice(3);
    feed.notice(2);
    feed.subs.forEach((s) => s.onEvent({ event: 'memory', id: null, data: '{"action":"added"}' }));
    await new Promise((r) => setTimeout(r, 50));
    expect(reads(spy)).toBe(2);
    feed.notice(4);
    await waitFor(() => expect(reads(spy)).toBe(3));
    hook.unmount();
    expect(feed.subs.size).toBe(0);
  });

  it('a feed reload reads the entry again and takes a restarted agentd’s revisions from 1', async () => {
    const feed = holdFeed();
    const spy = spyRequests();
    const hook = readers();
    await waitFor(() => expect(hook.result.current[0].isSuccess).toBe(true));
    feed.notice(7);
    await waitFor(() => expect(reads(spy)).toBe(2));
    feed.reload();
    await waitFor(() => expect(reads(spy)).toBe(3));
    feed.notice(1);
    await waitFor(() => expect(reads(spy)).toBe(4));
  });

  it('a notice that arrives while the first read is out reads the entry again after it', async () => {
    const feed = holdFeed();
    const bridge = getBridge();
    const real = bridge.agentd.request.bind(bridge.agentd);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let n = 0;
    const spy = vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
      if (path !== '/character/runtime') return real(method, path, body);
      if (++n === 1) await held;
      return real(method, path, body);
    });
    const hook = readers();
    await waitFor(() => expect(hook.result.current[0].fetchStatus).toBe('fetching'));
    feed.notice(2);
    await new Promise((r) => setTimeout(r, 10));
    release();
    await waitFor(() => expect(reads(spy)).toBe(2));
    await waitFor(() => expect(hook.result.current[0].fetchStatus).toBe('idle'));
  });

  it('a reader that comes back after every reader left reads the entry again', async () => {
    const feed = holdFeed();
    const spy = spyRequests();
    const qc = createQueryClient();
    const first = readers(qc);
    await waitFor(() => expect(first.result.current[0].isSuccess).toBe(true));
    first.unmount();
    expect(feed.subs.size).toBe(0);
    const again = readers(qc);
    await waitFor(() => expect(reads(spy)).toBe(2));
    expect(again.result.current[0].data).toBeDefined();
  });

  it('a visible, idle page reads the entry once in 60 s: no interval refetch remains', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    holdFeed();
    const spy = spyRequests();
    const qc = createQueryClient();
    const hook = readers(qc);
    await waitFor(() => expect(hook.result.current[0].isSuccess).toBe(true));
    expect(document.hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reads(spy)).toBe(1);
    expect(qc.getQueryCache().find({ queryKey: RUNTIME_KEY })?.observers.every((o) => !o.options.refetchInterval)).toBe(true);
  });
});
