import { QueryObserver } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { createFakeBridge } from '../../src/bridge/fake';
import { CODING_KEYS, RECAP_KEY, TASK_KEY } from '../../src/data/accessReset';
import { rereadOnCharacterSwitch } from '../../src/data/characterSwitch';
import { DIAG_STATE_KEY } from '../../src/data/diag';
import { createQueryClient } from '../../src/data/queryClient';
import { ROSTER_KEY } from '../../src/data/roster';

it.each([
  ['a switch', 'b', DIAG_STATE_KEY],
  ['switching while a recap loads', 'b', [...RECAP_KEY, 'raw', '']],
  ['switching while a task guess loads', 'b', TASK_KEY],
  ['switching while the coding sessions load', 'b', [CODING_KEYS[0]]],
  ['a failed switch', 'a', ROSTER_KEY],
  ['removing the last character', null, ROSTER_KEY],
] as const)('keeps the current result after %s even when the first read finishes late', async (_, current, queryKey) => {
  const before = await createFakeBridge({ surface: 'main', still: true }).app.runtime();
  const client = createQueryClient();
  let first!: (v: string[]) => void;
  const after: string[] = current ? [current] : [];
  const read = vi.fn(async () => after).mockReturnValueOnce(new Promise((ok) => { first = ok; }));
  const observer = new QueryObserver(client, { queryKey, queryFn: read, staleTime: Infinity });
  const close = observer.subscribe(() => {});
  let push!: (s: RuntimeSnapshot) => void;
  rereadOnCharacterSwitch(client, (cb) => ((push = cb), () => {}));
  push({ ...before, character: { ...before.character, current: 'a', switching: true } });
  push({ ...before, character: { ...before.character, current, switching: false } });
  first(['before']);
  await vi.waitFor(() => expect(observer.getCurrentResult().isSuccess).toBe(true));
  expect(observer.getCurrentResult().data).toEqual(after);
  close();
});

it('reads her motions again when only her look changes', async () => {
  const before = await createFakeBridge({ surface: 'main', still: true }).app.runtime();
  const client = createQueryClient();
  const read = vi.fn(async () => []);
  const close = new QueryObserver(client, { queryKey: ['character', 'motions'], queryFn: read, staleTime: Infinity }).subscribe(() => {});
  let push!: (s: RuntimeSnapshot) => void;
  rereadOnCharacterSwitch(client, (cb) => ((push = cb), () => {}));
  const look = (appearance: string) => push({ ...before, avatar: { ...before.avatar, appearance } });
  look('one');
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  look('two');
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  close();
});
