// What a page shows of agentd comes back by itself once agentd runs, without a manual 重试.
import { QueryObserver } from '@tanstack/react-query';
import { expect, it } from 'vitest';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { refetchFailedWhenAgentdUp } from '../../src/data/agentdUp';
import { createQueryClient } from '../../src/data/queryClient';

const settle = () => new Promise((r) => setTimeout(r, 0));

function follow() {
  const client = createQueryClient();
  let push: (s: RuntimeSnapshot) => void = () => {};
  refetchFailedWhenAgentdUp(client, (cb) => ((push = cb), () => {}));
  return { client, push: (agentd_connection: RuntimeSnapshot['agentd_connection']) => push({ agentd_connection } as RuntimeSnapshot) };
}

it('retries a failed read on reconnect only while its page is open', async () => {
  const { client, push } = follow();
  let up = false;
  const observer = new QueryObserver(client, { queryKey: ['brief', 'day'], queryFn: async () => { if (!up) throw new Error('unreachable'); return 'brief'; } });
  let readWhileClosed = false;
  const abandoned = new QueryObserver(client, { queryKey: ['memory'], queryFn: async () => {
    if (up) readWhileClosed = true;
    throw new Error('unreachable');
  } });
  push('offline');
  const off = observer.subscribe(() => {});
  const close = abandoned.subscribe(() => {});
  await settle();
  close();
  expect(observer.getCurrentResult().status).toBe('error');
  up = true;
  push('connected');
  await settle();
  expect(observer.getCurrentResult().data).toBe('brief');
  expect(readWhileClosed).toBe(false);
  off();
});

it('reads again a page query still on its way to the agentd that stopped', async () => {
  const { client, push } = follow();
  const answers: Array<(ok: boolean) => void> = [];
  const observer = new QueryObserver(client, {
    queryKey: ['brief', 'day'],
    queryFn: () => new Promise<string>((resolve, reject) => answers.push((ok) => (ok ? resolve('brief') : reject(new Error('unreachable'))))),
  });
  push('offline');
  const off = observer.subscribe(() => {});
  push('connected');
  answers[0]!(false);
  await settle();
  answers.at(-1)!(true);
  await settle();
  expect(observer.getCurrentResult()).toMatchObject({ status: 'success', data: 'brief' });
  off();
});
