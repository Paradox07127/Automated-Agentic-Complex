import type { VisualStateKey } from '../../domain/states';
import { stateVisual } from '../../domain/status';
import { StateGlyph } from './StateGlyph';
import styles from './StatusLamp.module.css';

/** 游戏方灯（工厂 state_* 灯）配状态词 */
export interface StatusLampProps {
  state: VisualStateKey;
  /** 改写状态词（「运行中」「没有响应」）；不给用 status.ts 的词 */
  label?: string;
  onDark?: boolean;
  /** md：14 px 方灯；sm：行内 8 px 小标配 12 px 字（设置行、列表行、读数旁） */
  size?: 'md' | 'sm';
  wrap?: boolean;
}

export function StatusLamp({ state, label, onDark, size = 'md', wrap }: StatusLampProps) {
  const v = stateVisual(state);
  return (
    <span className={styles.lamp} data-stub="StatusLamp" data-tone={v.tone} data-shape={v.shape} data-size={size} data-on-dark={onDark || undefined} data-wrap={wrap || undefined}>
      <i className={styles.light} aria-hidden="true">
        {size === 'sm' && <StateGlyph shape={v.shape} size={8} />}
      </i>
      <span>{label ?? v.label}</span>
    </span>
  );
}
