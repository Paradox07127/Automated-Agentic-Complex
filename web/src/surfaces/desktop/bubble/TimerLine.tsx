import type { CSSProperties } from 'react';
import type { CollapseTimer } from './useCollapse';

/** The 2 px line that runs out with `timer`, afresh for each run (`timer.key`). */
export function TimerLine({ timer, className }: { timer: CollapseTimer; className: string | undefined }) {
  return (
    <span
      key={timer.key}
      className={className}
      data-timer=""
      data-paused={timer.paused ? '' : undefined}
      aria-hidden="true"
      style={{ '--timer-ms': `${timer.ms}ms`, '--timer-from': String(timer.ms / timer.total) } as CSSProperties}
    />
  );
}
