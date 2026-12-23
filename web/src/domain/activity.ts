import { activity } from '../../../protocol/i18n/zh-Hans/domain.json';
import i18next from '../i18n';

/** activity.py ACTIVITIES, read off their names. */
const ACTIVITIES = Object.keys(activity).filter((id) => id !== 'other') as Exclude<keyof typeof activity, 'other'>[];
/** What PUT /context/activity accepts as a correction (api/observation.py: anything but `unknown`). */
export const CORRECTABLE_ACTIVITIES: ReadonlyArray<string> = ACTIVITIES.filter((id) => id !== 'unknown');

export const activityLabel = (id: string): string => i18next.t((ACTIVITIES as readonly string[]).includes(id) ? `domain:activity.${id as (typeof ACTIVITIES)[number]}` : 'domain:activity.other');
