// 概览统计的算式：同小时均值只算有记录的天，秒数在整点处换写法，概览的运行时读数跟着 /feed 的运行时通知走。
import { createElement, type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBridge, type StreamEvent } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import type { WireRuntimePublic } from '../../src/domain';
import i18next from '../../src/i18n';
import type { BriefRangeDay } from '../../src/pages/overview/briefDay';
import { useKernelRead } from '../../src/pages/overview/kernel';
import { hm, hourAvg, ms } from '../../src/pages/overview/stats';
import { pluginsOn, pluginsReset } from './plugins';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  pluginsReset();
});

function day(date: string, recorded: boolean, at10 = 0): BriefRangeDay {
  const active = Array.from({ length: 24 }, (_, h) => (h === 10 ? at10 : 0));
  return { date, recorded, active_min: active, said: Array(24).fill(0), tasks: Array(24).fill(0), total: { active_min: at10, said: 0, self: 0, replied: 0, done: 0, err: 0 } };
}

describe('hour means', () => {
  it('are taken over the recorded days only', () => {
    const days = [1, 2, 3, 4, 5].map((n) => day(`2026-12-0${n}`, false)).concat([day('2026-12-06', true, 60), day('2026-12-07', true, 60)]);
    expect(hourAvg(days)?.[10]).toBe(60);
  });

  it('are absent when no recorded day holds minutes', () => {
    expect(hourAvg([day('2026-12-01', false), day('2026-12-02', true)])).toBeNull();
  });
});

describe('seconds as text', () => {
  it('a value that rounds to an hour reads as an hour', () => {
    expect(ms(3599.8)).toBe(hm(60));
  });

  it('a value that rounds to a minute reads as a minute', () => {
    expect(ms(59.6)).toBe(i18next.t('overview:stats.ms', { m: 1, s: '00' }));
  });
});

describe("the overview's runtime read", () => {
  it('takes a runtime notice on /feed with no other reader mounted', async () => {
    pluginsOn('light_ai');
    const subs = new Set<(e: StreamEvent) => void>();
    vi.spyOn(getBridge().feed, 'subscribe').mockImplementation((onEvent) => {
      subs.add(onEvent);
      return () => subs.delete(onEvent);
    });
    let retention = 30;
    vi.spyOn(getBridge().agentd, 'request').mockImplementation(async () => ({ status: 200, body: { history_retention: retention } as unknown as WireRuntimePublic }));
    const qc = createQueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: qc }, children);
    const hook = renderHook(() => useKernelRead(null, (r) => r.history_retention), { wrapper });
    await waitFor(() => expect(hook.result.current.data).toBe(30));
    retention = 7;
    subs.forEach((s) => s({ event: 'runtime', id: null, data: JSON.stringify({ seq: 1, revision: 2 }) }));
    await waitFor(() => expect(hook.result.current.data).toBe(7));
  });
});
