import type { AvatarDetails } from '../../bridge/protocol';
import type { Health } from '../../domain';
import i18next from '../../i18n';
import { suspendedText } from './avatarDetails';

/** Why there is no frame chart to draw; a suspended host sends no frame data. */
export function renderWhy(available: boolean, avatar: Health['avatar'] | null, details: AvatarDetails | null = null): string {
  if (!available) return i18next.t('diag:renderWhy.unavailable');
  if (avatar && avatar.child !== 'running' && avatar.child !== 'external') return i18next.t('diag:renderWhy.notRunning');
  const suspended = details?.pipeline?.suspended;
  return suspended != null ? suspendedText(suspended) : i18next.t('diag:renderWhy.noFrames');
}
