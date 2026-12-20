import i18next from '../i18n';

/** activity.py ACTIVITIES; `unknown` cannot be chosen as a correction. */
const ACTIVITIES = [
  'editing_code',
  'terminal',
  'using_assistant',
  'writing',
  'chatting',
  'browsing',
  'designing',
  'spreadsheet',
  'managing_files',
  'with_character',
  'build_failed',
  'comparing_sources',
  'watching_video',
  'waiting_approval',
  'typing',
  'reading',
  'meeting',
  'gaming',
  'switching',
  'away',
  'unreadable',
  'unknown',
] as const;
/** What PUT /context/activity accepts as a correction (api/observation.py: anything but `unknown`). */
export const CORRECTABLE_ACTIVITIES: ReadonlyArray<string> = ACTIVITIES.filter((id) => id !== 'unknown');

/** Name of an activity id; one this list does not know reads 其他活动. */
export const activityLabel = (id: string): string => i18next.t((ACTIVITIES as readonly string[]).includes(id) ? `domain:activity.${id as (typeof ACTIVITIES)[number]}` : 'domain:activity.other');
