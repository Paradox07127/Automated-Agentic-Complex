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
      onReselect?: ((id: string) => void) | undefined;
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
  const body = <CompactProvider value={compact}>{p.children}</CompactProvider>;
  return (
    <section ref={ref} className={styles.panel} data-g="detail" data-switch="panel" aria-label={'label' in p ? p.label : undefined}>
      {'label' in p ? (
        <div className={styles.body} data-pane={p.pane}>
          {body}
        </div>
      ) : (
        <>
          <GameTabs label={t('panel.tabs')} tabs={p.tabs} value={p.value} onChange={p.onTab} onReselect={p.onReselect} />
          <div className={styles.body} data-pane={p.pane} role="tabpanel" aria-label={p.tabs.find((x) => x.id === p.value)?.label}>
            {body}
          </div>
        </>
      )}
    </section>
  );
}
