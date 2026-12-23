import { useEffect, useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getBridge } from '../../bridge';
import { appNow } from '../../bridge/clock';
import { dayKey } from '../../domain';
import type { DemoState } from '../../shell/demo';
import { overviewOf, readRole, readSnapshot, type RoleRead } from './load';
import { useKeptError } from '../../data/keptError';

const RELOAD_ON: ReadonlySet<string> = new Set(['agent_run', 'agent_interaction', 'delivery', 'commitment', 'approval', 'task']);

/** 每日简报 counts tasks and reminders that changed; its other figures wait for the page's own reread. */
const briefChanged = (e: { event: string; data: string }) =>
  e.event === 'commitment' || e.event === 'delivery' || (e.event === 'task' && ['succeeded', 'failed'].includes((JSON.parse(e.data) as { state?: string }).state ?? ''));

const NO_ROLE: RoleRead = { character: { name: null, head: null }, role: null };

/**
 * `/agent/snapshot`, read again on the feed's events, and with `role` who she is and what she does.
 * `on` lets Home read each from the plug-ins that own it even while 每日简报 is off; `state` and `demo` are the pages' URL demos.
 */
export function useOverview(demo: string | null, state: DemoState | null, on: { snapshot: boolean; role: boolean }) {
  const client = useQueryClient();
  const core = { staleTime: Number.POSITIVE_INFINITY } as const;
  const ready = state !== 'loading';
  // The pages' clocks (useNow) start from the snapshot's `now`: a page that mounts reads it again rather than start from a cached one.
  const q = useKeptError(useQuery({ ...core, queryKey: ['overview', demo, 'snapshot'], queryFn: () => readSnapshot(demo, demo === 'fail' || state === 'error'), enabled: ready && on.snapshot, refetchOnMount: 'always' }));
  const role = useQuery({ ...core, queryKey: ['overview', demo, 'role'], queryFn: readRole, enabled: ready && on.role });

  const live = on.snapshot && q.data !== undefined;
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
        const queryKey = due === 'all' ? ['overview', demo] : ['overview', demo, 'snapshot'];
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
        void reload('all');
      },
    );
  }, [live, client, demo]);

  // A disabled query still returns what it cached while it was on.
  const read = on.snapshot ? q.data : undefined;
  const data = useMemo(() => {
    const s = { ...overviewOf(read), ...(role.data ?? NO_ROLE) };
    // `sparse`: a quiet day on the fake bridge, only a reminder ahead.
    const sparse = demo === 'sparse' && !window.agenticComplex;
    return state === 'empty' || sparse ? { ...s, pending: [], tasks: [], deliveries: [], reminders: sparse ? s.reminders : [] } : s;
  }, [read, role.data, state, demo]);
  return { q, data };
}
