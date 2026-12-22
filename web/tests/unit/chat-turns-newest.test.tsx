import type { ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import type { WireTurn } from '../../src/domain';
import { useTurns } from '../../src/pages/chat/useChatData';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const turn = (id: number) =>
  ({ id, turn_id: `t${id}`, user_text: `line ${id}`, reply: `reply ${id}`, source: 'text', state: 'completed', started_at: id, ended_at: id + 1, character_id: 'c' }) as unknown as WireTurn;

const page = (from: number, to: number, before: number | null) => ({ turns: Array.from({ length: to - from + 1 }, (_, i) => turn(from + i)), before });

describe('useTurns refetchNewest', () => {
  it('an earlier read that answers last does not cut the turns a later read brought', async () => {
    const held: Array<(body: unknown) => void> = [];
    let newest = 0;
    vi.spyOn(getBridge().agentd, 'request').mockImplementation((_method, path) => {
      if (path.endsWith('?before=99')) return Promise.resolve({ status: 200, body: page(97, 98, null) } as never);
      if (newest++ === 0) return Promise.resolve({ status: 200, body: page(99, 100, 99) } as never);
      return new Promise((r) => held.push((body) => r({ status: 200, body } as never)));
    });
    const qc = createQueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
    const hook = renderHook(() => useTurns('conv-1'), { wrapper });
    await waitFor(() => expect(hook.result.current.turnIds.has('t100')).toBe(true));
    await act(() => hook.result.current.query.fetchNextPage());
    await waitFor(() => expect(hook.result.current.query.data?.pages).toHaveLength(2));

    act(() => {
      hook.result.current.refetchNewest();
      hook.result.current.refetchNewest();
    });
    await waitFor(() => expect(held).toHaveLength(2));
    await act(async () => held[1]!(page(100, 102, 100)));
    await waitFor(() => expect(hook.result.current.turnIds.has('t102')).toBe(true));
    await act(async () => held[0]!(page(99, 101, 99)));
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(hook.result.current.turnIds.has('t102')).toBe(true);
    expect(newest).toBe(3);
  });
});
