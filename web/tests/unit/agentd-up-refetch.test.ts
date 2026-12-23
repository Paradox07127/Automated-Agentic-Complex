// What a page shows of agentd comes back by itself once agentd runs, without a manual 重试.
import { QueryObserver } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import type { AgentdConnection } from '../../src/bridge/protocol';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { agentdConnectionQuery } from '../../src/data/agentdConnection';
import { refetchFailedWhenAgentdUp } from '../../src/data/agentdUp';
import { createQueryClient } from '../../src/data/queryClient';

const snap = (state: RuntimeSnapshot['processes']['agentd']['state']) =>
  ({ processes: { agentd: { state } } }) as unknown as RuntimeSnapshot;
const settle = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => vi.useRealTimers());

function follow() {
  const client = createQueryClient();
  let push: (s: RuntimeSnapshot) => void = () => {};
  refetchFailedWhenAgentdUp(client, (cb) => ((push = cb), () => {}));
  return { client, push: (state: Parameters<typeof snap>[0]) => push(snap(state)) };
}

it.each(['running', 'external'] as const)('reads again a page query that failed while agentd was starting once agentd is %s', async (state) => {
  const { client, push } = follow();
  let up = false;
  const observer = new QueryObserver(client, { queryKey: ['brief', 'day'], queryFn: async () => { if (!up) throw new Error('unreachable'); return 'brief'; } });
  push('starting');
  const off = observer.subscribe(() => {});
  await settle();
  expect(observer.getCurrentResult().status).toBe('error');
  up = true;
  push(state);
  await settle();
  expect(observer.getCurrentResult().data).toBe('brief');
  off();
});

it('reads again a page query still on its way to the agentd that stopped', async () => {
  const { client, push } = follow();
  const answers: Array<(ok: boolean) => void> = [];
  const observer = new QueryObserver(client, {
    queryKey: ['brief', 'day'],
    queryFn: () => new Promise<string>((resolve, reject) => answers.push((ok) => (ok ? resolve('brief') : reject(new Error('unreachable'))))),
  });
  push('backoff');
  const off = observer.subscribe(() => {});
  push('running');
  answers[0]!(false);
  await settle();
  answers.at(-1)!(true);
  await settle();
  expect(observer.getCurrentResult()).toMatchObject({ status: 'success', data: 'brief' });
  off();
});

it('shows the connection once the shell\'s feed has reconnected', async () => {
  vi.useFakeTimers();
  const client = createQueryClient();
  let now: AgentdConnection = 'offline';
  const observer = new QueryObserver(client, agentdConnectionQuery(async () => now, client));
  const off = observer.subscribe(() => {});
  await vi.advanceTimersByTimeAsync(0);
  expect(observer.getCurrentResult().data).toBe('offline');
  now = 'connected';
  await vi.advanceTimersByTimeAsync(3_000);
  expect(observer.getCurrentResult().data).toBe('connected');
  off();
});
