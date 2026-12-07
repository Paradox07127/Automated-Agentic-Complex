import type { IconName } from '../../ui';
import { Barcode, RailCell } from '../../ui/game';
import { navigate } from '../../shell/nav';
import styles from './Rail.module.css';

export type RailItem = 'overview' | 'look' | 'motion' | 'voice';

const ITEMS: ReadonlyArray<{ id: RailItem; label: string; icon: IconName }> = [
  { id: 'overview', label: '总览', icon: 'user' },
  { id: 'look', label: '外观', icon: 'look' },
  { id: 'motion', label: '动作', icon: 'play' },
  { id: 'voice', label: '声线', icon: 'mic' },
];

export interface RailProps {
  value: RailItem | 'mmd';
  /** The current item's 导入 page is open: its cell still goes back to the item's first page. */
  sub?: boolean;
  /** Motion switches wait to be saved: 动作 carries the orange diamond. */
  unsaved?: boolean;
  onGo: (item: RailItem) => void;
  /** The MMD cell, which leaves this page; absent, it goes at once. */
  onMmd?: () => void;
}

/** 最右的竖栏：顶上白色条码帽，下面总览、外观、动作、声线，刻度尺之后是去 MMD 页的格；当前项白底黄边。 */
export function Rail({ value, sub, unsaved, onGo, onMmd }: RailProps) {
  return (
    <nav className={styles.rail} data-g="menu" aria-label="角色分区" data-guide="char-sections">
      <div className={styles.top} aria-hidden="true">
        <Barcode width={30} height={5} />
      </div>
      {ITEMS.map((x) => (
        <RailCell
          key={x.id}
          label={x.label}
          icon={x.icon}
          current={x.id === value}
          mark={x.id === 'motion' && unsaved === true}
          onClick={() => (x.id !== value || sub) && onGo(x.id)}
        />
      ))}
      <i className={styles.ruler} aria-hidden="true" />
      <RailCell label="MMD" icon="radio" current={value === 'mmd'} onClick={() => value !== 'mmd' && (onMmd ? onMmd() : navigate({ page: 'character', pane: 'mmd' }))} />
    </nav>
  );
}
