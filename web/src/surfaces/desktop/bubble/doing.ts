import i18next from '../../../i18n';
import { readPresence, stateLabel } from '../tags/presence';

/** The 正在做 line of the status column and 控制台's card: agentd's `role.doing`, else her state word. */
export function doingOf(raw: unknown): string {
  const { offline, role } = readPresence(raw);
  return offline ? i18next.t('surfaces:agentd.unreachable') : role?.doing ?? stateLabel(role?.state ?? 'idle');
}
