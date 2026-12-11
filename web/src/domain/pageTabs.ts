// Tabs of pages that the shell's nav targets and palette hints name.
import i18next from '../i18n';

/** The 简报 page's four tabs. */
export type BriefTab = 'ov' | 'char' | 'tm' | 'dt';

export type GroupId = 'general' | 'behavior' | 'render' | 'speak' | 'perm' | 'privacy' | 'kernel' | 'services' | 'keys' | 'data' | 'about';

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
  group('render'),
  group('speak'),
  group('perm'),
  group('privacy'),
  group('kernel'),
  group('services'),
  group('keys'),
  group('data'),
  group('about'),
];

/** 「设置 › <分组>」 for a group id, the path hints name. */
export function settingPath(id: string): string {
  const label = SETTING_GROUPS.find((g) => g.id === id)?.label;
  return label ? i18next.t('settings:path.group', { group: label }) : i18next.t('common:nav.settings');
}
