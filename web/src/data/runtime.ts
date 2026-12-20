import { useEffect } from 'react';
import { queryOptions, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { getBridge } from '../bridge';
import { get } from '../bridge/agentd';
import type { WireRuntimePublic } from '../domain';

/** The one cache entry for `GET /character/runtime`: the sidebar, ⌘K and every page read it. */
export const RUNTIME_KEY = ['runtime'] as const;

/** `demo` reaches only the fake bridge's mock, under its own entry. */
const fakeDemo = (demo: string | null | undefined) => (!window.agenticComplex && demo ? demo : null);

export const runtimeKey = (demo?: string | null) => {
  const d = fakeDemo(demo);
  return d ? [...RUNTIME_KEY, d] : RUNTIME_KEY;
};

/** The shared read of the entry, for useQuery and fetchQuery alike. */
export const runtimeQuery = (demo?: string | null) => {
  const d = fakeDemo(demo);
  return queryOptions({ queryKey: runtimeKey(demo), queryFn: () => get<WireRuntimePublic>(`/character/runtime${d ? `?demo=${d}` : ''}`), staleTime: 30_000 });
};

/** Per client: its one `/feed` follower, how many readers hold it, and the newest notice revision it acted on. */
const followers = new WeakMap<QueryClient, { readers: number; revision: number; stop: () => void }>();

/** agentd publishes `runtime` {revision} when the snapshot changes (runtime_notice.py); a newer revision, or a feed
 *  reload after missed events, reads the entry again. */
function followRuntime(qc: QueryClient): () => void {
  let f = followers.get(qc);
  if (!f) {
    const entry = { readers: 0, revision: 0, stop: () => {} };
    // A read still out may carry the snapshot from before the notice; an invalidation alone would join it.
    const reread = () => void qc.cancelQueries({ queryKey: RUNTIME_KEY }).then(() => qc.invalidateQueries({ queryKey: RUNTIME_KEY }));
    entry.stop = getBridge().feed.subscribe(
      (e) => {
        if (e.event !== 'runtime') return;
        const { revision } = JSON.parse(e.data) as { revision: number };
        if (revision <= entry.revision) return;
        entry.revision = revision;
        reread();
      },
      () => {
        // A restarted agentd counts its revisions from 1 again.
        entry.revision = 0;
        reread();
      },
    );
    f = entry;
    followers.set(qc, f);
    // The feed replays nothing to a new follower: notices sent while none listened are read here.
    void qc.invalidateQueries({ queryKey: RUNTIME_KEY });
  }
  const held = f;
  held.readers += 1;
  return () => {
    held.readers -= 1;
    if (held.readers > 0) return;
    held.stop();
    followers.delete(qc);
  };
}

/** `enabled: false` (its feature is off): no read and no feed follower. */
export function useRuntimePublic<T = WireRuntimePublic>({ demo, select, enabled = true }: { demo?: string | null; select?: (r: WireRuntimePublic) => T; enabled?: boolean } = {}) {
  const qc = useQueryClient();
  useEffect(() => (enabled ? followRuntime(qc) : undefined), [qc, enabled]);
  return useQuery({ ...runtimeQuery(demo), select, enabled });
}

/** 重新检测: agentd rescans the installed runtimes (`refresh=1`); the reply replaces the shared entry. */
export async function refreshRuntime(qc: QueryClient, demo?: string | null): Promise<WireRuntimePublic> {
  const d = fakeDemo(demo);
  // A read sent before the rescan would otherwise land after it and write the older snapshot back.
  await qc.cancelQueries({ queryKey: runtimeKey(demo) });
  const r = await get<WireRuntimePublic>(`/character/runtime?refresh=1${d ? `&demo=${d}` : ''}`);
  await qc.cancelQueries({ queryKey: runtimeKey(demo) });
  qc.setQueryData(runtimeKey(demo), r);
  return r;
}
