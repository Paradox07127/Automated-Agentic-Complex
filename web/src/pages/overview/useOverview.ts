import { useEffect, useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getBridge } from '../../bridge';
import { appNow } from '../../bridge/clock';
import { dayKey } from '../../domain';
import type { DemoState } from '../../shell/demo';
import { overviewOf, readSnapshot } from './load';
import { DIAG_STATE_KEY } from '../../data/diag';
import { useKeptError } from '../../data/keptError';

const RELOAD_ON: ReadonlySet<string> = new Set(['agent_run', 'agent_interaction', 'delivery', 'commitment', 'approval', 'task']);

/** 每日简报 counts tasks and reminders that changed; its other figures wait for the page's own reread. */
const briefChanged = (e: { event: string; data: string }) =>
  e.event === 'commitment' || e.event === 'delivery' || (e.event === 'task' && ['succeeded', 'failed'].includes((JSON.parse(e.data) as { state?: string }).state ?? ''));

/**
 * `/agent/snapshot`, read again on the feed's events. `on`: a plug-in that owns some of it runs; `state` is the page's URL demo.
 */
export function useOverview(state: DemoState | null, on: boolean) {
  const client = useQueryClient();
  // A page that mounts reads it again: an approval in a cached one may be settled or expired.
  const q = useKeptError(useQuery({ queryKey: ['overview', 'snapshot'], queryFn: readSnapshot, enabled: state !== 'loading' && on, staleTime: Number.POSITIVE_INFINITY, refetchOnMount: 'always' }));

  const live = on && q.data !== undefined;
  useEffect(() => {
    if (!live) return;
    let busy = false;
    let due: 'snapshot' | 'all' | null = null;
    let briefDue = false;
    // One read at a time; an event that lands during a read asks for one more after it.
    const reload = async (what: 'snapshot' | 'all') => {
      if (due !== 'all') due = what;
      if (busy) return;
      busy = true;
      while (due) {
        const queryKey = due === 'all' ? ['overview'] : ['overview', 'snapshot'];
        // A read already under way started before the event: wait for it, then read again.
        if (client.isFetching({ queryKey, type: 'active' }) === 0) due = null;
        const brief = briefDue;
        briefDue = false;
        await Promise.all([
          client.invalidateQueries({ queryKey }, { cancelRefetch: false }),
          brief && client.invalidateQueries({ queryKey: ['brief', 'day', dayKey(appNow())] }),
        ]);
      }
      busy = false;
    };
    return getBridge().feed.subscribe(
      (e) => {
        briefDue ||= briefChanged(e);
        // Of a session's events only a new state, not its progress lines.
        if (RELOAD_ON.has(e.event) || (e.event === 'session' && (JSON.parse(e.data) as { kind?: string }).kind === 'state')) void reload('snapshot');
      },
      () => {
        briefDue = true;
        void client.invalidateQueries({ queryKey: DIAG_STATE_KEY });
        void reload('all');
      },
    );
  }, [live, client]);

  // A disabled query still returns what it cached while it was on.
  const read = on ? q.data : undefined;
  const data = useMemo(() => {
    const s = overviewOf(read);
    return state === 'empty' ? { ...s, pending: [], tasks: [], deliveries: [], reminders: [] } : s;
  }, [read, state]);
  return { q, data };
}
