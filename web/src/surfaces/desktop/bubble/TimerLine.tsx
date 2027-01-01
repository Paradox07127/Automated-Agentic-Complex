import type { CSSProperties } from 'react';
import type { CollapseTimer } from './useCollapse';
import styles from './TimerLine.module.css';

/** The colour that goes once round a card's edge, clockwise from its top left corner, while `timer` runs, afresh for each run
 *  (`timer.key`): its lap done, the card goes. `d` is the card's outline; without it, its box with corners of `radius`. */
export function TimerLine({ timer, d, radius }: { timer: CollapseTimer; d?: string | undefined; radius?: number }) {
  const run = {
    className: styles.lap, pathLength: 1, 'data-timer': '', 'data-paused': timer.paused ? '' : undefined,
    style: { '--timer-ms': `${timer.ms}ms`, '--timer-from': String(timer.ms / timer.total) } as CSSProperties,
  };
  return (
    <svg key={timer.key} className={styles.ring} aria-hidden="true">
      {d ? <path {...run} d={d} /> : <rect {...run} rx={radius} />}
    </svg>
  );
}
