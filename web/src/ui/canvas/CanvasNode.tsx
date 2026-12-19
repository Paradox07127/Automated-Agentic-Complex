import type { CSSProperties, ReactNode } from 'react';
import { portsOf, type CanvasNodeBox, type CanvasPort } from './geometry';
import { at, toneStyle } from './tone';
import styles from './CanvasNode.module.css';

/**
 * card: a plate; trigger: a capsule, square on the left, round on the right; pill: a capsule round at both ends; add: a
 * dashed cell that is pressed, not selected or dragged, and has no ports; gap: a red dashed box that stands for something
 * missing on a path, which a wire dropped anywhere on it connects to (its first input).
 */
export type CanvasNodeShape = 'card' | 'trigger' | 'pill' | 'add' | 'gap';

/** A node on the canvas: a button at world position x, y of size w × h; the caller draws what is inside. */
export interface CanvasNodeProps extends CanvasNodeBox {
  /** Accessible name. */
  label: string;
  /** lit (on; a pill's ring turns yellow), off (grey), lock (a prerequisite is missing); off when not given. */
  state?: CanvasNodeBox['state'];
  /** card when not given. */
  shape?: CanvasNodeShape;
  /** A tag on the top-left corner, e.g. 插件. */
  badge?: ReactNode;
  /** What an add cell does when pressed (click, Enter or Space). */
  onPress?: () => void;
  selected?: boolean;
  /** Ports start a new wire (the canvas has onConnect). */
  linkable?: boolean;
  /** Icon and text. */
  children?: ReactNode;
}

function Ports({ side, list, linkable }: { side: 'in' | 'out'; list: CanvasPort[]; linkable: boolean | undefined }) {
  return list.map((p, i) => (
    <i
      key={p.id}
      className={styles.port}
      data-side={side}
      data-port={p.id}
      data-tone={p.tone}
      data-link={linkable || undefined}
      title={p.label}
      style={{ top: p.y == null ? `${(100 * (i + 1)) / (list.length + 1)}%` : `${p.y}px`, ...toneStyle(p.tone) }}
    />
  ));
}

export function CanvasNode({ id, x, y, w, h, ports, state = 'off', shape = 'card', badge, label, selected, linkable, children }: CanvasNodeProps) {
  const p = shape === 'add' ? { in: [], out: [] } : portsOf({ id, x, y, w, h, ports });
  return (
    <button
      type="button"
      className={styles.node}
      data-node={id}
      data-state={state}
      data-shape={shape}
      aria-label={label}
      aria-pressed={shape === 'add' ? undefined : !!selected}
      style={{ transform: at({ x, y }), width: w, height: h, '--nh': `${h}px` } as CSSProperties}
    >
      <Ports side="in" list={p.in} linkable={linkable} />
      {children}
      {badge != null && (
        <span className={styles.badge} data-badge="">
          {badge}
        </span>
      )}
      <Ports side="out" list={p.out} linkable={linkable} />
    </button>
  );
}
