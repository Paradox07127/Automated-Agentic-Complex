import { useQuery } from '@tanstack/react-query';
import { get } from '../../bridge/agentd';
import type { DesktopPresenceResponse } from '../../bridge/agentd-routes.generated';
import { doingOf } from '../../surfaces/desktop/tags/presence';

/** What she does now in the words of the status column beside her; null when that is nothing in particular. */
const doing = (p: DesktopPresenceResponse): string | null => (p.role.state === 'idle' && p.role.body.activity === null ? null : doingOf(p).label);

export const useDoing = (enabled = true) =>
  useQuery({ queryKey: ['desktop', 'presence'], queryFn: () => get<DesktopPresenceResponse>('/desktop/presence'), enabled, refetchInterval: 5_000, select: doing }).data ?? null;
