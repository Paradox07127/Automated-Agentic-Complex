import { useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { GameTabs, type GameTab } from '../../ui/game';
import { CompactProvider, useCompactScene } from './compact';
import styles from './Panel.module.css';

type PanelProps = (
  | {
      tabs: GameTab[];
      value: string;
      onTab: (id: string) => void;
    }
  | { label: string }
) & {
  pane?: string | undefined;
  children: ReactNode;
};

export function Panel(p: PanelProps) {
  const { t } = useTranslation('character');
  const ref = useRef<HTMLElement>(null);
  const compact = useCompactScene(ref);
  const tabbed = 'tabs' in p;
  return (
    <section ref={ref} className={styles.panel} data-g="detail" data-switch="panel" aria-label={tabbed ? undefined : p.label}>
      {tabbed && <GameTabs label={t('panel.tabs')} tabs={p.tabs} value={p.value} onChange={p.onTab} />}
      <div className={styles.body} data-pane={p.pane} role={tabbed ? 'tabpanel' : undefined} aria-label={tabbed ? p.tabs.find((x) => x.id === p.value)?.label : undefined}>
        <CompactProvider value={compact}>{p.children}</CompactProvider>
      </div>
    </section>
  );
}
