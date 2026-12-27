import type { CanvasNodeState } from './geometry';
import styles from './CanvasMark.module.css';

const GLYPH: Partial<Record<CanvasNodeState, string>> = {
  lit: 'M2.6 6.3 5 8.6 9.5 3.7',
  warn: 'M6 2.4V7M6 9.2v.5',
  wait: 'M3.6 5.6h4.8v3.6H3.6zM4.5 5.4V4a1.5 1.5 0 0 1 3 0v1.4',
};

/** A tree node's state as a round mark: a tick, an empty ring, an exclamation mark or a lock. */
export function CanvasMark({ state }: { state: CanvasNodeState }) {
  return (
    <i className={styles.mark} data-mark={state} aria-hidden="true">
      {GLYPH[state] && (
        <svg viewBox="0 0 12 12">
          <path d={GLYPH[state]} />
        </svg>
      )}
    </i>
  );
}
