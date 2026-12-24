import type { ContextActivityRequestRequest } from '../bridge/agentd-routes.generated';
import i18next from '../i18n';

type Correction = Extract<ContextActivityRequestRequest, { minutes: number }>['activity'];

/** What PUT /context/activity takes. */
export const CORRECTABLE_ACTIVITIES: readonly Correction[] = ['coding', 'typing', 'reading', 'watching', 'gaming', 'meeting', 'sharing', 'other'];

export const activityLabel = (id: string): string => i18next.t(`domain:activity.${id as Correction | 'away'}`);
