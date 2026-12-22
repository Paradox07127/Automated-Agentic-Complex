// 观察简报的 feed 事件：数据坏了也不抛错，按「已删除」处理，清掉所有已读的单份简报。
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StreamEvent } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { POLL_MS, useBriefs } from '../../src/pages/observe/useBriefs';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

describe('an observation_brief event', () => {
  it('with bad data drops every read report, as `deleted` does', () => {
    let onEvent: ((e: StreamEvent) => void) | null = null;
    window.agenticComplex = { ...createFakeBridge({ surface: 'main', still: true }), feed: { subscribe: (e) => ((onEvent = e), () => {}) } };
    const client = createQueryClient();
    client.setQueryData(['observe', 'brief', 'b1'], { id: 'b1', state: 'completed' });
    renderHook(() => useBriefs(), { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
    act(() => onEvent?.({ event: 'observation_brief', id: null, data: '{not json' }));
    expect(client.getQueryData(['observe', 'brief', 'b1'])).toBeUndefined();
  });
});

describe('a feed reload', () => {
  it('drops every read report too, since the events it missed may have withdrawn them', () => {
    let onReload: (() => void) | null = null;
    window.agenticComplex = { ...createFakeBridge({ surface: 'main', still: true }), feed: { subscribe: (_e, r) => ((onReload = r), () => {}) } };
    const client = createQueryClient();
    client.setQueryData(['observe', 'brief', 'b1'], { id: 'b1', state: 'completed' });
    renderHook(() => useBriefs(), { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
    act(() => onReload?.());
    expect(client.getQueryData(['observe', 'brief', 'b1'])).toBeUndefined();
  });
});

describe('立即生成 polling', () => {
  it('reads the list every 2 s for at most POLL_MS after the click, then waits for the feed', async () => {
    vi.useFakeTimers();
    try {
      expect(POLL_MS).toBe(5 * 60_000);
      const bridge = createFakeBridge({ surface: 'main', still: true });
      const real = bridge.agentd.request.bind(bridge.agentd);
      let reads = 0;
      vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
        if (path === '/observation/briefs') reads += 1;
        return (await real(method, path, body)) as never;
      });
      window.agenticComplex = { ...bridge, feed: { subscribe: () => () => {} } };
      const client = createQueryClient();
      renderHook(() => useBriefs(Date.now()), { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(reads).toBeGreaterThan(3);
      await act(() => vi.advanceTimersByTimeAsync(POLL_MS));
      const after = reads;
      await act(() => vi.advanceTimersByTimeAsync(POLL_MS));
      expect(reads).toBe(after);
      client.clear();
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });
});
