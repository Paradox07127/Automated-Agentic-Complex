// A read that failed while agentd was starting is read again once agentd runs, without a manual 重试.
import { QueryObserver } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { refetchFailedWhenAgentdUp } from '../../src/data/agentdUp';
import { createQueryClient } from '../../src/data/queryClient';

const snap = (state: RuntimeSnapshot['processes']['agentd']['state']) =>
  ({ processes: { agentd: { state } } }) as unknown as RuntimeSnapshot;
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('refetchFailedWhenAgentdUp', () => {
  it.each(['running', 'external'] as const)('re-reads a page query that failed while agentd was starting once agentd is %s', async (state) => {
    const client = createQueryClient();
    let push: (s: RuntimeSnapshot) => void = () => {};
    refetchFailedWhenAgentdUp(client, (cb) => {
      push = cb;
      return () => {};
    });
    let up = false;
    let reads = 0;
    const observer = new QueryObserver(client, {
      queryKey: ['brief', 'day'],
      queryFn: () => {
        reads += 1;
        return up ? Promise.resolve('brief') : Promise.reject(new Error('agentd is unreachable'));
      },
    });
    push(snap('starting'));
    const off = observer.subscribe(() => {});
    await settle();
    expect(observer.getCurrentResult().status).toBe('error');

    up = true;
    push(snap(state));
    await settle();
    expect(reads).toBe(2);
    expect(observer.getCurrentResult().data).toBe('brief');
    off();
  });

  it('re-reads the model settings that read fine before agentd restarted: which keys are saved may have changed', async () => {
    const client = createQueryClient();
    let push: (s: RuntimeSnapshot) => void = () => {};
    refetchFailedWhenAgentdUp(client, (cb) => {
      push = cb;
      return () => {};
    });
    let reads = 0;
    const observer = new QueryObserver(client, { queryKey: ['settings', 'models'], queryFn: () => Promise.resolve((reads += 1)) });
    const off = observer.subscribe(() => {});
    await settle();
    push(snap('backoff'));
    push(snap('running'));
    await settle();
    expect(reads).toBe(2);
    off();
  });

  it('re-reads a page query still on its way to the stopped agentd when the new one runs', async () => {
    const client = createQueryClient();
    let push: (s: RuntimeSnapshot) => void = () => {};
    refetchFailedWhenAgentdUp(client, (cb) => {
      push = cb;
      return () => {};
    });
    const answers: Array<(ok: boolean) => void> = [];
    const observer = new QueryObserver(client, {
      queryKey: ['brief', 'day'],
      queryFn: () => new Promise<string>((resolve, reject) => answers.push((ok) => (ok ? resolve('brief') : reject(new Error('agentd is unreachable'))))),
    });
    push(snap('backoff'));
    const off = observer.subscribe(() => {});
    push(snap('running'));
    answers[0]!(false);
    await settle();
    answers.at(-1)!(true);
    await settle();
    expect(observer.getCurrentResult()).toMatchObject({ status: 'success', data: 'brief' });
    off();
  });
});
