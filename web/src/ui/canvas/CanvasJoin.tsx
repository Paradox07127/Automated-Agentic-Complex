import { JOIN_HALF, type CanvasPoint } from './geometry';
import { at } from './tone';
import styles from './CanvasJoin.module.css';

/** "Any one of" diamond: the wires of its inputs end here and its own wires leave for its outputs. */
export interface CanvasJoinProps {
  id: string;
  label: string;
  /** Centre, from joinPoint. */
  center: CanvasPoint;
  lit: boolean;
}

export const joinAt = (c: CanvasPoint) => at({ x: c.x - JOIN_HALF, y: c.y - JOIN_HALF });

export function CanvasJoin({ id, label, center, lit }: CanvasJoinProps) {
  return (
    <span className={styles.join} data-join={id} data-lit={lit || undefined} style={{ transform: joinAt(center) }}>
      <span className={styles.label}>{label}</span>
    </span>
  );
}
