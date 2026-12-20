import { stateVisual, type VisualStateKey, type VisualTone } from '../domain';
import pill from './Pill.module.css';
import styles from './StatusTag.module.css';

/** 状态标签：Pill 的胶囊画法，颜色按状态（等你黄、进行中蓝、警示橙、失败红、其余灰）+ 文字，统一从 domain 的 stateVisual 取。 */
export interface StatusTagProps {
  /** 状态值 */
  state: VisualStateKey;
  /** 覆盖默认文字，例如「◆ 等你批准 · 2 张」 */
  label?: string;
  /** 只显示形状，文字仅供读屏 */
  iconOnly?: boolean;
}

const HUE: Record<VisualTone, string> = {
  waiting: 'yellow',
  running: 'blue',
  warning: 'orange',
  failed: 'red',
  ok: 'grey',
  idle: 'grey',
  cancelled: 'grey',
};

export function StatusTag({ state, label, iconOnly }: StatusTagProps) {
  const v = stateVisual(state);
  const text = label ?? v.label;
  // A leading glyph in a custom label would duplicate the shape channel.
  const shown = text.replace(/^[◆▲■✓□●▶]\s*/u, '');
  return (
    <span
      className={`${pill.pill} ${styles.tag}`}
      data-stub="StatusTag"
      data-tone={v.tone}
      data-hue={HUE[v.tone]}
      data-shape={v.shape}
      data-token={v.token}
      data-icon-only={iconOnly || undefined}
      role={iconOnly ? 'img' : undefined}
      aria-label={iconOnly ? text : undefined}
      title={iconOnly ? text : undefined}
    >
      {!iconOnly && <span className={styles.text}>{shown}</span>}
    </span>
  );
}
