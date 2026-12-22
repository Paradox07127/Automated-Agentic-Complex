// A finished character switch reads the overview's role again, even while its first read is still out.
import { QueryObserver } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { createFakeBridge } from '../../src/bridge/fake';
import { rereadOnCharacterSwitch } from '../../src/data/characterSwitch';
import { ROSTER_KEY } from '../../src/data/roster';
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

it("reads her actions again after a switch that ends while their first read, taken during it, is still out", async () => {
  const before = await createFakeBridge({ surface: 'main', still: true }).app.runtime();
  const client = createQueryClient();
  let first!: (v: object) => void;
  const motions = vi.fn((): Promise<object> => (motions.mock.calls.length === 1 ? new Promise((ok) => { first = ok; }) : Promise.resolve({ read: 'after' })));
  let push: (s: RuntimeSnapshot) => void = () => {};
  rereadOnCharacterSwitch(client, (cb) => {
    push = cb;
    return () => {};
  });
  push({ ...before, character: { ...before.character, current: 'a', switching: false } });
  push({ ...before, character: { ...before.character, current: 'a', switching: true } });
  new QueryObserver(client, { queryKey: ['character', 'motions'], queryFn: motions }).subscribe(() => {});
  await vi.waitFor(() => expect(first).toBeTypeOf('function'));
  push({ ...before, character: { ...before.character, current: 'b', switching: false } });
  first({ read: 'before' });
  await vi.waitFor(() => expect(client.getQueryData(['character', 'motions'])).toEqual({ read: 'after' }));
  expect(motions).toHaveBeenCalledTimes(2);
});

it('reads the roster again after a switch that falls back to the one it left: the shell marks the one it could not load', async () => {
  const before = await createFakeBridge({ surface: 'main', still: true }).app.runtime();
  const client = createQueryClient();
  const roster = vi.fn(() => Promise.resolve([]));
  new QueryObserver(client, { queryKey: ROSTER_KEY, queryFn: roster }).subscribe(() => {});
  let push: (s: RuntimeSnapshot) => void = () => {};
  rereadOnCharacterSwitch(client, (cb) => {
    push = cb;
    return () => {};
  });
  await vi.waitFor(() => expect(client.getQueryState(ROSTER_KEY)?.status).toBe('success'));
  push({ ...before, character: { ...before.character, current: 'a', switching: false } });
  push({ ...before, character: { ...before.character, current: 'a', switching: true } });
  push({ ...before, character: { ...before.character, current: 'a', switching: false } });
  await vi.waitFor(() => expect(roster).toHaveBeenCalledTimes(2));
});

it('reads her data again when the first character arrives in a library that was empty when the page loaded', async () => {
  const before = await createFakeBridge({ surface: 'main', still: true }).app.runtime();
  const client = createQueryClient();
  const state = vi.fn(() => Promise.resolve({}));
  new QueryObserver(client, { queryKey: ['character', 'state'], queryFn: state }).subscribe(() => {});
  let push: (s: RuntimeSnapshot) => void = () => {};
  rereadOnCharacterSwitch(client, (cb) => {
    push = cb;
    return () => {};
  });
  await vi.waitFor(() => expect(client.getQueryState(['character', 'state'])?.status).toBe('success'));
  push({ ...before, character: { ...before.character, current: null, switching: false } });
  push({ ...before, character: { ...before.character, current: null, switching: true } });
  push({ ...before, character: { ...before.character, current: 'b', switching: false } });
  await vi.waitFor(() => expect(state).toHaveBeenCalledTimes(2));
});
