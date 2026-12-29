import type { CSSProperties } from 'react';
import type { PageAnnotation } from '../../../../protocol/ui-bridge/annotations.mts';
import styles from './HoldRing.module.css';

/** From the ring's middle to the near corner of the number: just outside the ring, on its diagonal. */
const COUNT_GAP = 23;
const COUNT_SIZE = 18;

/** The countdown before she acts on the point in the middle of `a.rect`: a ring that fills once over `a.drawMs`, and the seconds left. */
export function HoldRing({ a, calm }: { a: PageAnnotation; calm: boolean }) {
  const x = a.rect.x + a.rect.width / 2, y = a.rect.y + a.rect.height / 2, seconds = Math.ceil(a.drawMs / 1000);
  const beside = (at: number, end: number) => (at + COUNT_GAP + COUNT_SIZE > end ? -COUNT_GAP - COUNT_SIZE : COUNT_GAP);
  const fill = { animationTimingFunction: calm ? `steps(${seconds})` : 'linear' };
  // `data-timer`: reduced motion leaves these animations their length.
  return (
    <div className={styles.hold} style={{ left: x, top: y, '--hold-ms': `${a.drawMs}ms` } as CSSProperties} data-hold="" aria-hidden="true">
      <svg className={styles.ring} viewBox="-28 -28 56 56">
        <circle className={styles.track} r="24.5" />
        <circle className={styles.edge} r="24.5" pathLength={1} style={fill} data-timer="" />
        <circle className={styles.fill} r="24.5" pathLength={1} style={fill} data-timer="" />
      </svg>
      <div className={styles.count} style={{ left: beside(x, window.innerWidth), top: beside(y, window.innerHeight), width: COUNT_SIZE, height: COUNT_SIZE }}>
        <div className={styles.digits} style={{ '--last': `${100 / seconds - 100}%`, animationTimingFunction: `steps(${seconds}, jump-none)` } as CSSProperties} data-timer="">
          {Array.from({ length: seconds }, (_, i) => <span key={i}>{seconds - i}</span>)}
        </div>
      </div>
    </div>
  );
}
