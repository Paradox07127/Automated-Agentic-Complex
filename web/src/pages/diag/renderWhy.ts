import type { AvatarDetails } from '../../bridge/protocol';
import type { Health } from '../../domain';
import i18next from '../../i18n';

const SUSPENDED = ['system_sleep', 'screen_sleep', 'session_inactive', 'switching'] as const;

/** Why the renderer sends no frame data. */
export function renderWhy(available: boolean, avatar: Health['avatar'] | null, details: AvatarDetails | null): string {
  if (!available) return i18next.t('diag:renderWhy.unavailable');
  if (avatar && !avatar.up) return i18next.t('diag:renderWhy.notRunning');
  const suspended = details?.pipeline?.suspended;
  if (suspended == null) return i18next.t('diag:renderWhy.noFrames');
  const known = SUSPENDED.find((code) => code === suspended);
  return known ? i18next.t('diag:renderWhy.pausedFor', { reason: i18next.t(`diag:renderWhy.suspend.${known}`) }) : i18next.t('diag:renderWhy.paused');
}
