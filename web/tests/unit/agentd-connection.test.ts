// A page opened while the shell's feed was still reconnecting learns of the connection without being opened again.
import { QueryObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentdConnection } from '../../src/bridge/protocol';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { AGENTD_CONNECTION_KEY, agentdConnectionQuery } from '../../src/data/agentdConnection';
import { refetchFailedWhenAgentdUp } from '../../src/data/agentdUp';
import { createQueryClient } from '../../src/data/queryClient';

const snap = (state: RuntimeSnapshot['processes']['agentd']['state']) =>
  ({ processes: { agentd: { state } } }) as unknown as RuntimeSnapshot;

afterEach(() => vi.useRealTimers());

describe('agentd connection', () => {
  it('is asked again while offline until the feed connects, then no more', async () => {
    vi.useFakeTimers();
    const client = createQueryClient();
    let now: AgentdConnection = 'offline';
    let reads = 0;
    const observer = new QueryObserver(client, agentdConnectionQuery(async () => (reads += 1, now), client));
    const off = observer.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(observer.getCurrentResult().data).toBe('offline');
    now = 'connected';
    await vi.advanceTimersByTimeAsync(3_000);
    expect(observer.getCurrentResult().data).toBe('connected');
    const settled = reads;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads).toBe(settled);
    off();
  });

  it('is not asked again while agentd is out of running, and is asked at once and then again while offline once it runs', async () => {
    vi.useFakeTimers();
    const client = createQueryClient();
    let push: (s: RuntimeSnapshot) => void = () => {};
    refetchFailedWhenAgentdUp(client, (cb) => ((push = cb), () => {}));
    let reads = 0;
    const observer = new QueryObserver(client, agentdConnectionQuery(async (): Promise<AgentdConnection> => (reads += 1, 'offline'), client));
    const off = observer.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    push(snap('failed'));
    const down = reads;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reads).toBe(down);
    push(snap('running'));
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toBe(down + 1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(reads).toBe(down + 2);
    off();
  });

  it('stays offline when agentd stops while a read is still on its way', async () => {
    const client = createQueryClient();
    let push: (s: RuntimeSnapshot) => void = () => {};
    refetchFailedWhenAgentdUp(client, (cb) => ((push = cb), () => {}));
    let answer: (c: AgentdConnection) => void = () => {};
    const observer = new QueryObserver(client, agentdConnectionQuery(() => new Promise<AgentdConnection>((r) => { answer = r; }), client));
    const off = observer.subscribe(() => {});
    push(snap('backoff'));
    answer('connected');
    await new Promise((r) => setTimeout(r, 0));
    expect(client.getQueryData(AGENTD_CONNECTION_KEY)).toBe('offline');
    expect(client.getQueryState(AGENTD_CONNECTION_KEY)).toMatchObject({ status: 'success', error: null });
    off();
  });
});
