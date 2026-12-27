// The model status on every page follows agentd's `runtime` notices on the feed.
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { getBridge, type StreamEvent } from '../../src/bridge';
import { refreshRuntime, useRuntimePublic } from '../../src/data/runtime';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { runtime } from '../../src/mock/runtime';
import { WithQuery } from './withQuery';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** agentd's `/character/runtime`, whose reads wait for `hold`, and the feed. */
function agentd() {
  const now = { ready: false, hold: Promise.resolve() };
  vi.spyOn(getBridge().agentd, 'request').mockImplementation(async (_, path) => {
    const body = { ...WIRE_RUNTIME, ready: now.ready } as never;
    if (!path.includes('refresh=1')) await now.hold;
    return { status: 200, body };
  });
  let event: (e: StreamEvent) => void = () => {};
  let reload = () => {};
  vi.spyOn(getBridge().feed, 'subscribe').mockImplementation((e, r) => ((event = e), (reload = r), () => {}));
  return { now, notice: (revision: number) => event({ event: 'runtime', id: null, data: JSON.stringify({ revision }) }), reload: () => reload() };
}
const read = () => renderHook(() => ({ ready: useRuntimePublic().data?.ready, qc: useQueryClient() as QueryClient }), { wrapper: WithQuery });

it('reads again on a notice, after a missed one, and from the first notice of a restarted agentd', async () => {
  const { now, notice, reload } = agentd();
  const { result } = read();
  const becomes = (ready: boolean) => waitFor(() => expect(result.current.ready).toBe(ready));
  await becomes(false);
  now.ready = true;
  notice(7);
  await becomes(true);
  now.ready = false;
  reload();
  await becomes(false);
  now.ready = true;
  notice(1);
  await becomes(true);
});

it('重新检测 is not undone by a read sent before it', async () => {
  const { now } = agentd();
  let release = () => {};
  now.hold = new Promise((r) => (release = r));
  const { result } = read();
  now.ready = true;
  await refreshRuntime(result.current.qc);
  release();
  await new Promise((r) => setTimeout(r, 0));
  await waitFor(() => expect(result.current.ready).toBe(true));
});

it('looks once for a sign-in made in a terminal when the window gets the focus, and not again once it is there', async () => {
  let signedIn = false;
  const request = vi.spyOn(getBridge().agentd, 'request').mockImplementation(async (_, path) => {
    // Without `refresh=1` agentd answers from its last look.
    if (path.includes('refresh=1')) signedIn = true;
    return { status: 200, body: runtime(signedIn ? null : 'kernel') as never };
  });
  const { result } = read();
  const looks = () => request.mock.calls.filter(([, path]) => path.includes('refresh=1')).length;
  const focus = () => act(async () => void window.dispatchEvent(new Event('focus')));
  await waitFor(() => expect(result.current.ready).toBe(false));
  await focus();
  await waitFor(() => expect(result.current.ready).toBe(true));
  await focus();
  expect(looks()).toBe(1);
});
