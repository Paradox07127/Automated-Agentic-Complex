import type { CSSProperties } from 'react';
import type { CollapseTimer } from './useCollapse';

/** The 2 px line that runs out with `timer`; key it by `timer.key` so each run starts afresh. */
export function TimerLine({ timer, className }: { timer: CollapseTimer; className: string | undefined }) {
  return (
    <span
      className={className}
      data-bubble-timer=""
      data-paused={timer.paused ? '' : undefined}
      aria-hidden="true"
      style={{ '--timer-ms': `${timer.ms}ms`, '--timer-from': String(timer.total > 0 ? timer.ms / timer.total : 1) } as CSSProperties}
    />
  );
}
