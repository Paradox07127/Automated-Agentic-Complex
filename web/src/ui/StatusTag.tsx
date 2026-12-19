import { stateVisual, type VisualStateKey, type VisualTone } from '../domain';
import { StatusLamp } from './game/StatusLamp';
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

const WAITS_ON_USER = new Set<VisualStateKey>(['waiting', 'awaiting_approval', 'awaiting_input', 'waiting_user']);

/** 任务和运行的状态：等用户的（等你、待批准、待回答）保留黄块 StatusTag，其余是 StatusLamp。 */
export function StatusTagOrLamp({ state, label }: { state: VisualStateKey; label: string }) {
  return WAITS_ON_USER.has(state) ? <StatusTag state={state} label={label} /> : <StatusLamp state={state} label={label} />;
}
