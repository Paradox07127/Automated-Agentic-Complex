import { activity } from '../../../protocol/i18n/zh-Hans/domain.json';
import i18next from '../i18n';

/** activity.py ACTIVITIES, as the activity names in protocol/i18n domain.json have them (less their `other`); `unknown` cannot be
 *  chosen as a correction. */
const ACTIVITIES = Object.keys(activity).filter((id) => id !== 'other') as Exclude<keyof typeof activity, 'other'>[];
/** What PUT /context/activity accepts as a correction (api/observation.py: anything but `unknown`). */
export const CORRECTABLE_ACTIVITIES: ReadonlyArray<string> = ACTIVITIES.filter((id) => id !== 'unknown');

/** Name of an activity id; one this list does not know reads 其他活动. */
export const activityLabel = (id: string): string => i18next.t((ACTIVITIES as readonly string[]).includes(id) ? `domain:activity.${id as (typeof ACTIVITIES)[number]}` : 'domain:activity.other');
