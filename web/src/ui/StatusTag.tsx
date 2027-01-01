import { stateVisual, type VisualStateKey, type VisualTone } from '../domain';
import pill from './Pill.module.css';
import styles from './StatusTag.module.css';

export interface StatusTagProps {
  state: VisualStateKey;
  label?: string;
  iconOnly?: boolean;
  /** A label that can be a sentence runs onto more lines rather than past its place. */
  wrap?: boolean;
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

export function StatusTag({ state, label, iconOnly, wrap }: StatusTagProps) {
  const v = stateVisual(state);
  const text = label ?? v.label;
  return (
    <span
      className={`${pill.pill} ${styles.tag}`}
      data-stub="StatusTag"
      data-tone={v.tone}
      data-hue={HUE[v.tone]}
      data-icon-only={iconOnly || undefined}
      data-wrap={wrap || undefined}
      role={iconOnly ? 'img' : undefined}
      aria-label={iconOnly ? text : undefined}
      title={iconOnly ? text : undefined}
    >
      {!iconOnly && <span className={styles.text}>{text}</span>}
    </span>
  );
}
