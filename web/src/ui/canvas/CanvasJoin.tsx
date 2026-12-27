import { JOIN_HALF, type CanvasPoint, type CanvasWireState } from './geometry';
import { at } from './tone';
import styles from './CanvasJoin.module.css';

/** "Any one of" diamond: the wires of its inputs end here and its own wires leave for its outputs. */
export interface CanvasJoinProps {
  id: string;
  label: string;
  /** Centre, from joinPoint. */
  center: CanvasPoint;
  lit: boolean;
  /** A tree's: the state of the wires that leave it. */
  state?: CanvasWireState | undefined;
  far?: boolean;
}

export const joinAt = (c: CanvasPoint) => at({ x: c.x - JOIN_HALF, y: c.y - JOIN_HALF });

export function CanvasJoin({ id, label, center, lit, state, far }: CanvasJoinProps) {
  return (
    <span className={styles.join} data-join={id} data-lit={lit || undefined} data-state={state} data-far={far || undefined} style={{ transform: joinAt(center) }}>
      <span className={styles.label}>{label}</span>
    </span>
  );
}
