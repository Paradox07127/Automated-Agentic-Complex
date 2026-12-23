import type { CSSProperties } from 'react';
import type { CollapseTimer } from './useCollapse';

/** The 2 px line that runs out with `timer`, afresh for each run (`timer.key`). */
export function TimerLine({ timer, className }: { timer: CollapseTimer; className: string | undefined }) {
  return (
    <span
      key={timer.key}
      className={className}
      data-bubble-timer=""
      data-paused={timer.paused ? '' : undefined}
      aria-hidden="true"
      style={{ '--timer-ms': `${timer.ms}ms`, '--timer-from': String(timer.ms / timer.total) } as CSSProperties}
    />
  );
}

/** Along the foot of what she says: a wave while her voice plays, else the time line. */
export function Foot({ speaking, timer, styles }: { speaking: boolean; timer: CollapseTimer | null; styles: CSSModuleClasses }) {
  if (!speaking) return timer && <TimerLine timer={timer} className={styles.timer} />;
  return (
    <span className={styles.wave} data-voice-wave="" aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}
