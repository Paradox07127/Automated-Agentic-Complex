// The 正在做 line of the bubble and of 控制台's card, from agentd's `/desktop/presence` `role` (`role.doing`).
import i18next from '../../../i18n';
import { ACTIVE, readPresence, stateLabel } from '../tags/presence';

interface Doing {
  text: string;
  /** Epoch seconds her run began; null while she is idle. */
  since: number | null;
}

/** `role.doing` first; an agentd without it gives the intention or state word while she runs, her activity while idle. */
export function doingOf(raw: unknown): Doing {
  const presence = readPresence(raw);
  if (presence.offline) return { text: i18next.t('surfaces:agentd.unreachable'), since: null };
  const view = presence.role;
  if (view && ACTIVE.has(view.state)) return { text: view.doing ?? view.intention ?? stateLabel(view.state), since: view.since };
  return { text: view?.doing ?? view?.activity ?? stateLabel(view?.state ?? 'idle'), since: null };
}
