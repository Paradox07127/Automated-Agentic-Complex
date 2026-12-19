import { useTranslation } from 'react-i18next';
import { keyText } from '../../bridge/platformText';
import { SearchField, Tabs } from '../../ui';
import { SETTING_GROUPS, type GroupId } from '../../domain/pageTabs';
import { GROUP_ICON } from './registry';
import styles from './SetNav.module.css';

/** Settings search (⌘F) in the top bar: the shared input capsule; Enter opens the first result, Esc clears it. */
export function SetSearch({ q, onQ, onEnter }: { q: string; onQ: (q: string) => void; onEnter: () => void }) {
  const { t } = useTranslation('settings');
  return (
    <span className={styles.search} data-guide="set-search">
      <SearchField look="capsule" value={q} label={t('search.placeholder')} placeholder={t('search.placeholder')} shortcut={keyText('⌘F')} onChange={onQ} onSubmit={onEnter} />
    </span>
  );
}

export interface SetNavProps {
  group: GroupId;
  /** Search is showing; no group reads as selected. */
  searching: boolean;
  /** ◆ reason per group (voice down, permission missing, kernel not ready). */
  marks: Partial<Record<GroupId, string>>;
  /** Groups holding unapplied drafts. */
  drafts: GroupId[];
  onGroup: (g: GroupId) => void;
}

/** The groups as the shared icon tabs; the plug-in group ('perm') is its own page, 功能. */
export function SetNav({ group, searching, marks, drafts, onGroup }: SetNavProps) {
  const { t } = useTranslation('settings');
  const tabs = SETTING_GROUPS.filter((g) => g.id !== 'perm').map((g) => ({ id: g.id, label: g.label, icon: GROUP_ICON[g.id], mark: marks[g.id], draft: drafts.includes(g.id) }));
  return <Tabs label={t('nav.label')} keys={false} value={searching ? '' : group} tabs={tabs} onChange={(id) => onGroup(id as GroupId)} />;
}
