import { useTranslation } from 'react-i18next';
import { keyText } from '../../bridge/platformText';
import { SearchField, Tabs } from '../../ui';
import { SETTING_GROUPS, type GroupId } from '../../domain/pageTabs';
import { GROUP_ICON, type RowGroup } from './registry';
import styles from './SetNav.module.css';

export function SetSearch({ q, onQ, onEnter }: { q: string; onQ: (q: string) => void; onEnter: () => void }) {
  const { t } = useTranslation('settings');
  return (
    <span className={styles.search} data-guide="set-search">
      <SearchField value={q} label={t('search.placeholder')} placeholder={t('search.placeholder')} shortcut={keyText('⌘F')} onChange={onQ} onSubmit={onEnter} />
    </span>
  );
}

interface SetNavProps {
  group: RowGroup;
  searching: boolean;
  /** ◆ reason per group (voice down, permission missing, kernel not ready). */
  marks: Partial<Record<GroupId, string>>;
  onGroup: (g: GroupId) => void;
}

/** The groups as the shared icon tabs; the plug-in rows are on a page of their own, 功能. */
export function SetNav({ group, searching, marks, onGroup }: SetNavProps) {
  const { t } = useTranslation('settings');
  const tabs = SETTING_GROUPS.map((g) => ({ id: g.id, label: g.label, icon: GROUP_ICON[g.id], mark: marks[g.id] }));
  return (
    <div className={styles.nav}>
      <Tabs label={t('nav.label')} value={searching ? '' : group} tabs={tabs} onChange={(id) => onGroup(id as GroupId)} />
    </div>
  );
}
