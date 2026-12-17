import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { keyText } from '../../bridge/platformText';
import { Icon, Tabs } from '../../ui';
import { SETTING_GROUPS, type GroupId } from '../../domain/pageTabs';
import { GROUP_ICON } from './registry';
import styles from './SetNav.module.css';

/** Settings search (⌘F) in the top bar: a white capsule; Enter opens the first result. On the smallest window it folds to a round button until focused. */
export function SetSearch({ q, onQ, onEnter }: { q: string; onQ: (q: string) => void; onEnter: () => void }) {
  const { t } = useTranslation('settings');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        input.current?.focus();
        input.current?.select();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <label className={styles.search} data-q={q ? '' : undefined} data-guide="set-search">
      <Icon name="search" size={16} />
      <input
        ref={input}
        type="text"
        value={q}
        placeholder={t('search.placeholder')}
        aria-label={t('search.placeholder')}
        onChange={(e) => onQ(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') onEnter();
          else if (e.key === 'Escape' && q) {
            e.preventDefault();
            e.stopPropagation();
            onQ('');
          }
        }}
      />
      <kbd className={styles.kbd} aria-hidden="true">
        {keyText('⌘F')}
      </kbd>
    </label>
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
