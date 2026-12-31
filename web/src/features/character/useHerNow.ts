import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getBridge } from '../../bridge';
import { get } from '../../bridge/agentd';
import type { DesktopPresenceResponse } from '../../bridge/agentd-routes.generated';
import { reread } from '../../data/queryClient';
import { useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import { doingOf } from '../../surfaces/desktop/tags/presence';

const herNow = (p: DesktopPresenceResponse) => ({
  doing: p.role.state === 'idle' && p.role.body.activity === null ? null : doingOf(p).label,
  mood: p.role.body.mood,
});

/**
 * `doing`: what she does now in the words of the status column beside her; null when that is nothing in particular, while she is
 * hidden or has no model, and while agentd does not answer. `mood`: her last one known, also while she is hidden.
 * agentd's `/desktop/presence` is read once; each `presence` on the feed then takes its place.
 */
export function useHerNow(enabled = true): { doing: string | null; mood: DesktopPresenceResponse['role']['body']['mood'] } {
  const qc = useQueryClient();
  const runtime = useRuntimeSnapshot();
  const character = runtime?.character.current;
  const on = enabled && runtime?.agentd_connection === 'connected';
  // Before the query, so that the feed is followed by the time the read goes out and no change falls between them.
  useEffect(() => {
    if (!on) return;
    const queryKey = ['desktop', 'presence', character];
    return getBridge().feed.subscribe(
      (e) => {
        if (e.event !== 'presence') return;
        const presence = JSON.parse(e.data) as DesktopPresenceResponse | { seq: number };
        // The feed's replay keeps only the newest one; the older ones come without their value.
        if (!('role' in presence)) return;
        void qc.cancelQueries({ queryKey });
        qc.setQueryData(queryKey, presence);
      },
      () => void reread(qc, { queryKey }),
    );
  }, [qc, on, character]);
  const { data, isError } = useQuery({
    queryKey: ['desktop', 'presence', character], queryFn: () => get<DesktopPresenceResponse>('/desktop/presence'), enabled: on, select: herNow,
  });
  const shown = on && !isError && !runtime.visibility.hidden && runtime.processes.avatar.state !== 'stopped';
  return { doing: shown ? data?.doing ?? null : null, mood: data?.mood ?? null };
}
