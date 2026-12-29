import { useQuery } from '@tanstack/react-query';
import { get } from '../../bridge/agentd';
import type { DesktopPresenceResponse } from '../../bridge/agentd-routes.generated';
import { useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import { doingOf } from '../../surfaces/desktop/tags/presence';

/** What she does now in the words of the status column beside her; null when that is nothing in particular. */
const doing = (p: DesktopPresenceResponse): string | null => (p.role.state === 'idle' && p.role.body.activity === null ? null : doingOf(p).label);

/** Null too while she is hidden or has no model, and while agentd does not answer. */
export function useDoing(enabled = true): string | null {
  const runtime = useRuntimeSnapshot();
  const on = enabled && runtime !== null && !runtime.visibility.hidden && runtime.processes.avatar.state !== 'stopped';
  const { data, isError } = useQuery({
    queryKey: ['desktop', 'presence', runtime?.character.current], queryFn: () => get<DesktopPresenceResponse>('/desktop/presence'), enabled: on, refetchInterval: 5_000, select: doing,
  });
  return on && !isError ? data ?? null : null;
}
