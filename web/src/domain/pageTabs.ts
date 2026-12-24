// Tabs of pages that the shell's nav targets and palette hints name.
import i18next from '../i18n';

/** The 简报 page's side tab a link opens. */
export type BriefTab = 'char' | 'tm';

export type GroupId = 'general' | 'behavior' | 'desktop' | 'render' | 'kernel' | 'privacy' | 'keys' | 'about';

const group = (id: GroupId) => ({
  id,
  get label() {
    return i18next.t(`settings:groups.${id}.label`);
  },
});

/** Settings groups in tab order, by what the user comes for. */
export const SETTING_GROUPS: Array<{ id: GroupId; label: string }> = [
  group('general'),
  group('behavior'),
  group('desktop'),
  group('render'),
  group('kernel'),
  group('privacy'),
  group('keys'),
  group('about'),
];

/** 「设置 › <分组>」 for a group id, the path hints name. */
export function settingPath(id: string): string {
  const label = SETTING_GROUPS.find((g) => g.id === id)?.label;
  return label ? i18next.t('settings:path.group', { group: label }) : i18next.t('common:nav.settings');
}
