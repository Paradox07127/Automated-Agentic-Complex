import { useCallback, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useNow } from '../../shell/clock';
import { useDevMode } from '../../shell/devMode';
import { pageKeysOff, Tabs, type IconName } from '../../ui';
import { navigate as go, useParam } from '../../shell/nav';
import { TraceView } from '../trace/Page';
import { recentErrors, useErrors } from './errors';
import { NowView } from './NowView';

type Tab = 'overview' | 'usage' | 'errors' | 'turns' | 'logs';
const TABS: ReadonlyArray<{ id: Tab; icon: IconName; label: 'overview' | 'usage' | 'errors' | 'chatTurns' | 'logs'; dev?: true }> = [
  { id: 'overview', icon: 'd-overview', label: 'overview' },
  { id: 'usage', icon: 'radio', label: 'usage' },
  { id: 'errors', icon: 'warn', label: 'errors' },
  { id: 'turns', icon: 'history', label: 'chatTurns', dev: true },
  { id: 'logs', icon: 'file', label: 'logs', dev: true },
];
const setTab = (id: Tab) => go({ page: 'diag', ...(id === 'overview' ? {} : { tab: id }) });

/** Without a tab, `item=usage` opens what was spent and `turn` that turn's error; out of 开发者模式 there is no 对话轮次 and no 日志. */
export function DiagPage() {
  const { t } = useTranslation(['diag', 'common']);
  const dev = useDevMode();
  const asked = useParam('tab');
  const item = useParam('item');
  const turn = useParam('turn');
  const list = TABS.filter((x) => dev || !x.dev);
  const tab = list.find((x) => x.id === asked)?.id ?? (item === 'usage' ? 'usage' : turn ? 'errors' : 'overview');
  const { q } = useErrors();
  const recent = recentErrors(q.data?.records ?? [], useNow());

  const pick = useCallback((id: string) => setTab(id as Tab), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || pageKeysOff(e)) return;
      const next = TABS.filter((x) => dev || !x.dev).find((_, i) => e.key === String(i + 1));
      if (!next) return;
      e.preventDefault();
      setTab(next.id);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [dev]);

  const tabs = (
    <Tabs
      label={t('tabs.label')}
      value={tab}
      tabs={list.map((x) => ({ id: x.id, label: t(`common:nav.${x.label}`), icon: x.icon, mark: x.id === 'errors' && recent > 0 ? t('errors.recent', { count: recent }) : undefined }))}
      onChange={pick}
    />
  );
  return tab === 'turns' || tab === 'logs' ? <TraceView tab={tab} tabs={tabs} /> : <NowView tab={tab} tabs={tabs} count={list.length} dev={dev} />;
}
