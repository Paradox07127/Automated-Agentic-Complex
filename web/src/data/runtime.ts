import { useEffect } from 'react';
import { queryOptions, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { getBridge } from '../bridge';
import { get } from '../bridge/agentd';
import type { WireRuntimePublic } from '../domain';
import { usePlugins } from '../shell/plugins';
import { reread } from './queryClient';

/** The one cache entry for `GET /character/runtime`: the sidebar, ⌘K and every page read it. */
const RUNTIME_KEY = ['runtime'] as const;

export const RUNTIME_QUERY = queryOptions({ queryKey: RUNTIME_KEY, queryFn: () => get<WireRuntimePublic>('/character/runtime'), staleTime: 30_000 });

/** Per client: its one `/feed` follower, how many readers hold it, and the newest notice revision it acted on. */
const followers = new WeakMap<QueryClient, { readers: number; revision: number; stop: () => void }>();

/** Looks for a sign-in made in a terminal, which sends no notice, each time the window gets the focus. */
function watchSignIn(qc: QueryClient): () => void {
  const look = () => {
    const routes = qc.getQueryData<WireRuntimePublic>(RUNTIME_KEY)?.routes;
    // A failed look leaves what is shown; the next focus looks again.
    if (routes && Object.values(routes).some((r) => r.error === 'native_login_required')) void refreshRuntime(qc).catch(() => {});
  };
  window.addEventListener('focus', look);
  return () => window.removeEventListener('focus', look);
}

/** For a page that reads the entry without the feed: the shell gives the first-time setup none. */
export function useSignInWatch(enabled: boolean) {
  const qc = useQueryClient();
  useEffect(() => (enabled ? watchSignIn(qc) : undefined), [qc, enabled]);
}

/** agentd publishes `runtime` {revision} when the snapshot changes (runtime_notice.py); a newer revision, or a feed
 *  reload after missed events, reads the entry again. */
function followRuntime(qc: QueryClient): () => void {
  let f = followers.get(qc);
  if (!f) {
    const entry = { readers: 0, revision: 0, stop: () => {} };
    const unwatch = watchSignIn(qc);
    const unsubscribe = getBridge().feed.subscribe(
      (e) => {
        if (e.event !== 'runtime') return;
        const { revision } = JSON.parse(e.data) as { revision: number };
        if (revision <= entry.revision) return;
        entry.revision = revision;
        void reread(qc, { queryKey: RUNTIME_KEY });
      },
      () => {
        // A restarted agentd counts its revisions from 1 again.
        entry.revision = 0;
        void reread(qc, { queryKey: RUNTIME_KEY });
      },
    );
    entry.stop = () => {
      unwatch();
      unsubscribe();
    };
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
export function useRuntimePublic<T = WireRuntimePublic>({ select, enabled = true }: { select?: (r: WireRuntimePublic) => T; enabled?: boolean } = {}) {
  const qc = useQueryClient();
  useEffect(() => (enabled ? followRuntime(qc) : undefined), [qc, enabled]);
  return useQuery({ ...RUNTIME_QUERY, select, enabled });
}

/** Whether her engine opens files of itself: Pi gets its file tools with `tasks` 派发任务与定时任务. */
export const opensFiles = (tasks: boolean, engine: string | undefined): boolean => tasks || (engine !== undefined && engine !== 'pi');

/** One part of it, read only while a kernel plug-in that owns it runs. */
export function useKernelRead<T>(select: (r: WireRuntimePublic) => T) {
  const plugins = usePlugins();
  return useRuntimePublic({ select, enabled: plugins.light_ai });
}

/** Rescans sent, and per client the newest of them that answered. */
let rescans = 0;
const newest = new WeakMap<QueryClient, { rescan: number; reply: WireRuntimePublic }>();

/** 重新检测: agentd rescans the installed runtimes (`refresh=1`); the reply replaces the shared entry. One that answers after
 *  a later rescan did gives that one's reply: its own may be from before a sign-in. */
export async function refreshRuntime(qc: QueryClient): Promise<WireRuntimePublic> {
  const rescan = ++rescans, told = followers.get(qc)?.revision;
  // A read sent before the rescan would otherwise land after it and write the older snapshot back.
  await qc.cancelQueries({ queryKey: RUNTIME_KEY });
  const r = await get<WireRuntimePublic>('/character/runtime?refresh=1');
  const last = newest.get(qc);
  if (last && last.rescan > rescan) return last.reply;
  newest.set(qc, { rescan, reply: r });
  // Something changed meanwhile: the reply may be from before it.
  if (followers.get(qc)?.revision !== told) return qc.fetchQuery({ ...RUNTIME_QUERY, staleTime: 0 });
  await qc.cancelQueries({ queryKey: RUNTIME_KEY });
  qc.setQueryData(RUNTIME_KEY, r);
  return r;
}
