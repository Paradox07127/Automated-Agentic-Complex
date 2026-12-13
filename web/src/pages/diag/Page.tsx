// 诊断: 现在 (NowView) and 回看 (对话轮次, 事件线, 行为决策, 日志) under one set of tabs.
import { Navigate } from '@tanstack/react-router';
import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDevMode } from '../../shell/devMode';
import { pageKeysOff, Tabs } from '../../ui';
import { useGo, useParam } from '../overview/nav';
import { TraceView } from '../trace/Page';
import { BehaviorView } from './BehaviorView';
import { NowView, tabLabel, TABS, type Tab } from './NowView';
import styles from './Diag.module.css';

const asTab = (v: string | null): Tab | null => TABS.find((t) => t.id === v)?.id ?? null;

/**
 * Lays the rail out on whole tabs: it starts at a tab, ends at the last one that fits whole, and fades a little at an edge with
 * tabs past it. `show` is a tab to bring in, at the rail's end when it lies past it.
 */
function fitRail(el: HTMLElement, show?: Element | null) {
  el.style.width = '';
  const room = el.clientWidth;
  const box = el.getBoundingClientRect();
  const spans = [...el.querySelectorAll('[role="tab"]')].map((t) => {
    const r = t.getBoundingClientRect();
    return { t, l: r.left - box.left + el.scrollLeft, r: r.right - box.left + el.scrollLeft };
  });
  let start = el.scrollLeft;
  const s = show ? spans.find((x) => x.t === show) : undefined;
  if (s && s.l < start) start = s.l;
  else if (s && s.r > start + room) start = spans.find((x) => s.r - x.l <= room)?.l ?? s.l;
  if (el.scrollWidth > room) {
    start = start <= 0.5 ? 0 : (spans.find((x) => x.l >= start - 0.5)?.l ?? start);
    const end = Math.max(...spans.filter((x) => x.l >= start - 0.5 && x.r - start <= room + 0.5).map((x) => x.r));
    if (Number.isFinite(end)) el.style.width = `${end - start}px`;
  }
  el.scrollLeft = start;
  el.toggleAttribute('data-before', el.scrollLeft > 1);
  el.toggleAttribute('data-after', el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
}

/** The tab rail's ref: whole tabs only, scrolling snaps a tab at a time, and the open tab is in view however it was opened. */
function useWholeTabs(tab: Tab) {
  const [el, rail] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (el) fitRail(el, el.querySelector('[role="tab"][aria-selected="true"]'));
  }, [el, tab]);
  useLayoutEffect(() => {
    if (!el || typeof ResizeObserver === 'undefined') return;
    const fit = () => fitRail(el);
    const ro = new ResizeObserver(fit);
    if (el.parentElement) ro.observe(el.parentElement);
    el.addEventListener('scrollend', fit);
    return () => {
      ro.disconnect();
      el.removeEventListener('scrollend', fit);
    };
  }, [el]);
  return rail;
}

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
  const rail = useWholeTabs(tab);
  const tabs = (marks: Partial<Record<Tab, string>> = {}) => (
    <div ref={rail} className={styles.tabsRail}>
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
