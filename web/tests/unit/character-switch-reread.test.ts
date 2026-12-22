// A finished character switch reads the overview's role again, even while its first read is still out.
import { QueryObserver } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { createFakeBridge } from '../../src/bridge/fake';
import { rereadOnCharacterSwitch } from '../../src/data/characterSwitch';
import { createQueryClient } from '../../src/data/queryClient';

it('reads the overview\'s role again after a switch that ends while its first read is still out', async () => {
  const before = await createFakeBridge({ surface: 'main', still: true }).app.runtime();
  const client = createQueryClient();
  let first!: (v: object) => void;
  const role = vi.fn((): Promise<object> => (role.mock.calls.length === 1 ? new Promise((ok) => { first = ok; }) : Promise.resolve({ read: 'after' })));
  new QueryObserver(client, { queryKey: ['overview', null, 'role'], queryFn: role, staleTime: Number.POSITIVE_INFINITY }).subscribe(() => {});
  let push: (s: RuntimeSnapshot) => void = () => {};
  rereadOnCharacterSwitch(client, (cb) => {
    push = cb;
    return () => {};
  });
  await vi.waitFor(() => expect(first).toBeTypeOf('function'));
  push({ ...before, character: { ...before.character, current: 'a', switching: false } });
  push({ ...before, character: { ...before.character, current: 'b', switching: false } });
  first({ read: 'before' });
  await vi.waitFor(() => expect(client.getQueryData(['overview', null, 'role'])).toEqual({ read: 'after' }));
  expect(role).toHaveBeenCalledTimes(2);
});

it("reads 行为决策's state log again after a switch: agentd keeps one per character", async () => {
  const before = await createFakeBridge({ surface: 'main', still: true }).app.runtime();
  const client = createQueryClient();
  const log = vi.fn(() => Promise.resolve([]));
  new QueryObserver(client, { queryKey: ['character', 'history', '24h'], queryFn: log }).subscribe(() => {});
  let push: (s: RuntimeSnapshot) => void = () => {};
  rereadOnCharacterSwitch(client, (cb) => {
    push = cb;
    return () => {};
  });
  await vi.waitFor(() => expect(client.getQueryState(['character', 'history', '24h'])?.status).toBe('success'));
  push({ ...before, character: { ...before.character, current: 'a', switching: false } });
  push({ ...before, character: { ...before.character, current: 'b', switching: false } });
  await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(2));
});
