// A finished character switch reads what she does again, even while its first read is still out.
import { QueryObserver } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { createFakeBridge } from '../../src/bridge/fake';
import { rereadOnCharacterSwitch } from '../../src/data/characterSwitch';
import { DIAG_STATE_KEY } from '../../src/data/diag';
import { createQueryClient } from '../../src/data/queryClient';

it('reads what she does again after a switch that ends while its first read is still out', async () => {
  const before = await createFakeBridge({ surface: 'main', still: true }).app.runtime();
  const client = createQueryClient();
  let first!: (v: object) => void;
  const state = vi.fn((): Promise<object> => (state.mock.calls.length === 1 ? new Promise((ok) => { first = ok; }) : Promise.resolve({ read: 'after' })));
  new QueryObserver(client, { queryKey: DIAG_STATE_KEY, queryFn: state, staleTime: Number.POSITIVE_INFINITY }).subscribe(() => {});
  let push: (s: RuntimeSnapshot) => void = () => {};
  rereadOnCharacterSwitch(client, (cb) => {
    push = cb;
    return () => {};
  });
  await vi.waitFor(() => expect(first).toBeTypeOf('function'));
  push({ ...before, character: { ...before.character, current: 'a', switching: false } });
  push({ ...before, character: { ...before.character, current: 'b', switching: false } });
  first({ read: 'before' });
  await vi.waitFor(() => expect(client.getQueryData(DIAG_STATE_KEY)).toEqual({ read: 'after' }));
  expect(state).toHaveBeenCalledTimes(2);
});
