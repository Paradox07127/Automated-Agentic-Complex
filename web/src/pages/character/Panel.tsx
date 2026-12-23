import { useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { GameTabs, type GameTab } from '../../ui/game';
import { CompactProvider, useCompactScene } from './compact';
import styles from './Panel.module.css';

/** Tabs over the rows, or only a name where the pane draws its own head. */
type PanelProps = (
  | {
      tabs: GameTab[];
      value: string;
      onTab: (id: string) => void;
      /** A click on the tab already lit. */
      onReselect?: ((id: string) => void) | undefined;
    }
  | { label: string }
) & {
  /** `data-pane` of the body. */
  pane?: string | undefined;
  children: ReactNode;
};

/** 详情页右侧面板（外观、动作、声线、设定）：游戏页签条（或由面板自画头），下面的行直接放在训练场上；宽度是 Operator 按页给的 `--panel-w`，紧凑场景里行和控件取紧凑款。 */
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
