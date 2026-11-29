import { useRef, type ReactNode } from 'react';
import { Tabs, type TabsProps } from '../../ui';
import { GameTabs, type GameTab } from '../../ui/game';
import { CompactProvider, useCompactScene } from './compact';
import styles from './Panel.module.css';

export interface PanelProps {
  tabs: GameTab[];
  value: string;
  onTab: (id: string) => void;
  /** The micro label over the right end of the tab bar's white rule. */
  tail?: string;
  /** The settings page's icon tabs in place of the game tab bar; a tab with `changed` gets its small square. */
  icons?: boolean;
  /** `data-pane` of the body. */
  pane?: string | undefined;
  children: ReactNode;
}

/** Game tabs as the settings page's icon tabs: a tab with `changed` gets the small square and says so to screen readers. */
export const iconTabs = (tabs: GameTab[]): TabsProps['tabs'] =>
  tabs.map((t) => ({ id: t.id, label: t.label, icon: t.icon, ...(t.count != null ? { count: t.count } : {}), draft: t.changed === true, ariaLabel: t.changed ? `${t.label}（有改动）` : t.label }));

/** 详情页右侧面板（外观、动作、编排、设定）：游戏页签条，下面的行直接放在训练场上；宽度是 Operator 按页给的 `--panel-w`，紧凑场景里行和控件取紧凑款。 */
export function Panel(p: PanelProps) {
  const ref = useRef<HTMLElement>(null);
  const compact = useCompactScene(ref);
  return (
    <section ref={ref} className={styles.panel} data-g="detail" data-switch="panel">
      {p.icons ? (
        <div className={styles.icons} data-theme="dark">
          <Tabs label="角色页签" keys={false} tabs={iconTabs(p.tabs)} value={p.value} onChange={p.onTab} />
        </div>
      ) : (
        <GameTabs label="角色页签" tabs={p.tabs} value={p.value} {...(p.tail ? { tail: p.tail } : {})} onChange={p.onTab} />
      )}
      <div className={styles.body} data-pane={p.pane} role="tabpanel" aria-label={p.tabs.find((t) => t.id === p.value)?.label}>
        <CompactProvider value={compact}>{p.children}</CompactProvider>
      </div>
    </section>
  );
}
