import { useTranslation } from 'react-i18next';
import type { IconName } from '../../ui';
import { Barcode, RailCell } from '../../ui/game';
import { navigate } from '../../shell/nav';
import styles from './Rail.module.css';

export type RailItem = 'overview' | 'look' | 'motion' | 'voice';

const ITEMS: ReadonlyArray<{ id: RailItem; label: 'overview' | 'appearance' | 'motions' | 'voiceStyle'; icon: IconName }> = [
  { id: 'overview', label: 'overview', icon: 'user' },
  { id: 'look', label: 'appearance', icon: 'look' },
  { id: 'motion', label: 'motions', icon: 'play' },
  { id: 'voice', label: 'voiceStyle', icon: 'mic' },
];

export interface RailProps {
  value: RailItem | 'mmd';
  /** The current item's 导入 page is open: its cell still goes back to the item's first page. */
  sub?: boolean;
  /** Motion switches wait to be saved: 动作 carries the orange diamond. */
  unsaved?: boolean;
  onGo: (item: RailItem) => void;
  /** The 舞蹈 cell, which leaves this page; absent, it goes at once. */
  onMmd?: () => void;
  /** The lit cell pressed again: opens or closes the panel where it is a drawer. */
  onCurrent?: () => void;
}

/** 最右的竖栏：顶上白色条码帽，下面总览、外观、动作、声线，刻度尺之后是去舞蹈页的格；当前项白底黄边，再按一次开合抽屉式面板。 */
export function Rail({ value, sub, unsaved, onGo, onMmd, onCurrent }: RailProps) {
  const { t } = useTranslation(['character', 'common']);
  return (
    <nav className={styles.rail} data-g="menu" aria-label={t('rail.label')} data-guide="char-sections">
      <div className={styles.top} aria-hidden="true">
        <Barcode width={30} height={5} />
      </div>
      {ITEMS.map((x) => (
        <RailCell
          key={x.id}
          label={t(`common:nav.${x.label}`)}
          icon={x.icon}
          current={x.id === value}
          mark={x.id === 'motion' && unsaved === true}
          onClick={() => (x.id !== value || sub ? onGo(x.id) : onCurrent?.())}
        />
      ))}
      <i className={styles.ruler} aria-hidden="true" />
      <RailCell
        label={t('common:nav.dance')}
        icon="radio"
        current={value === 'mmd'}
        onClick={() => (value !== 'mmd' ? (onMmd ? onMmd() : navigate({ page: 'character', pane: 'mmd' })) : onCurrent?.())}
      />
    </nav>
  );
}
