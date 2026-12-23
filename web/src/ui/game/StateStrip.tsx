import type { VisualStateKey } from '../../domain/states';
import { stateVisual } from '../../domain/status';
import { StateGlyph } from './StateGlyph';
import styles from './StateStrip.module.css';

/** 设备状态条（游戏 BuildingState*） */
export interface StateStripProps {
  state: VisualStateKey;
  /** 改写状态词（「出错了」「堵住」「已暂停」）；不给用 status.ts 的词 */
  label?: string;
  why?: string;
}

const BAND = new Set(['failed', 'warning', 'cancelled']);

export function StateStrip({ state, label, why }: StateStripProps) {
  const v = stateVisual(state);
  return (
    <span className={styles.strip} data-stub="StateStrip" data-tone={v.tone} data-band={BAND.has(v.tone) || undefined}>
      {v.tone === 'running' ? (
        <span className={styles.chev} aria-hidden="true" data-shape="ring">
          <i />
          <i />
          <i />
        </span>
      ) : (
        <StateGlyph shape={v.shape} />
      )}
      <span className={styles.word}>{label ?? v.label}</span>
      {why != null && (
        <span className={styles.why} title={why}>
          │ {why}
        </span>
      )}
    </span>
  );
}
