import { stateVisual, type VisualStateKey } from '../domain';
import { StatusLamp } from './game/StatusLamp';
import styles from './StatusTag.module.css';

/** 状态标签：框型（实线框、墨块、黄块）+ 文字，统一从 domain 的 stateVisual 取。 */
export interface StatusTagProps {
  /** 状态值 */
  state: VisualStateKey;
  /** 覆盖默认文字，例如「◆ 等你批准 · 2 张」 */
  label?: string;
  /** 只显示形状，文字仅供读屏 */
  iconOnly?: boolean;
}

export function StatusTag({ state, label, iconOnly }: StatusTagProps) {
  const v = stateVisual(state);
  const text = label ?? v.label;
  // A leading glyph in a custom label would duplicate the shape channel.
  const shown = text.replace(/^[◆▲■✓□●▶]\s*/u, '');
  return (
    <span
      className={styles.tag}
      data-stub="StatusTag"
      data-tone={v.tone}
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
