// 诊断: 现在 (NowView) and 回看 (对话轮次, 事件线, 行为决策, 日志) under one set of tabs.
import { Navigate } from '@tanstack/react-router';
import { useCallback, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useDevMode } from '../../shell/devMode';
import { pageKeysOff, Tabs } from '../../ui';
import { useGo, useParam } from '../overview/nav';
import { TraceView } from '../trace/Page';
import { BehaviorView } from './BehaviorView';
import { NowView, tabLabel, TABS, type Tab } from './NowView';
import styles from './Diag.module.css';

const asTab = (v: string | null): Tab | null => TABS.find((t) => t.id === v)?.id ?? null;

/** A developer page: with 开发者模式 off its URL goes to 主页, as the menus do not list it. */
export function DiagPage() {
  return useDevMode() ? <DiagTabs /> : <Navigate to="/home" replace />;
}

function DiagTabs() {
  const { t } = useTranslation('diag');
  const go = useGo();
  const item = useParam('item');
  const tab: Tab = asTab(useParam('tab')) ?? (item === 'usage' ? 'flow' : item === 'state' ? 'state' : 'overview');
  const setTab = useCallback((id: Tab) => go({ page: 'diag', ...(id === 'overview' ? {} : { tab: id }) }), [go]);
  const tabs = (marks: Partial<Record<Tab, string>> = {}) => (
    <div className={styles.tabsRail}>
      <Tabs label={t('tabs.label')} keys={false} value={tab} tabs={TABS.map((x) => ({ id: x.id, label: tabLabel(x.id), icon: x.icon, mark: marks[x.id], gap: x.id === 'turns' }))} onChange={(id) => setTab(asTab(id) ?? 'overview')} />
    </div>
  );

  // 1–9 jump to a tab.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || pageKeysOff(e)) return;
      const n = /^[1-9]$/.test(e.key) ? TABS[Number(e.key) - 1] : undefined;
      if (!n) return;
      e.preventDefault();
      setTab(n.id);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [setTab]);

  if (tab === 'turns' || tab === 'lanes' || tab === 'logs') return <TraceView tab={tab} tabs={tabs()} />;
  if (tab === 'behavior') return <BehaviorView tabs={tabs()} />;
  return <NowView tab={tab} item={item} onTab={setTab} tabs={tabs} />;
}
