import { useCallback, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { PageReads } from '../../features/fix';
import { useDevMode } from '../../shell/devMode';
import { pageKeysOff, Tabs, type IconName } from '../../ui';
import { navigate as go, useParam } from '../../shell/nav';
import { TraceView } from '../trace/Page';
import { NowView } from './NowView';

type Tab = 'overview' | 'turns' | 'logs';
const TABS: ReadonlyArray<{ id: Tab; icon: IconName; label: 'overview' | 'chatTurns' | 'logs' }> = [
  { id: 'overview', icon: 'd-overview', label: 'overview' },
  { id: 'turns', icon: 'history', label: 'chatTurns' },
  { id: 'logs', icon: 'file', label: 'logs' },
];
const asTab = (v: string | null): Tab => TABS.find((t) => t.id === v)?.id ?? 'overview';
const setTab = (id: Tab) => go({ page: 'diag', ...(id === 'overview' ? {} : { tab: id }) });

/** Out of 开发者模式 every address opens the overview without its internal numbers. */
export function DiagPage() {
  return useDevMode() ? <DiagTabs /> : <NowView dev={false} />;
}

function DiagTabs() {
  const { t } = useTranslation(['diag', 'common']);
  const tab = asTab(useParam('tab'));
  const pick = useCallback((id: string) => setTab(asTab(id)), []);
  const tabs = <Tabs label={t('tabs.label')} value={tab} tabs={TABS.map((x) => ({ id: x.id, label: t(`common:nav.${x.label}`), icon: x.icon }))} onChange={pick} />;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || pageKeysOff(e)) return;
      const next = TABS.find((_, i) => e.key === String(i + 1));
      if (!next) return;
      e.preventDefault();
      setTab(next.id);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  return tab === 'overview' ? <NowView dev tabs={tabs} /> : <PageReads><TraceView tab={tab} tabs={tabs} /></PageReads>;
}
