import type { CSSProperties, ReactNode } from 'react';
import { portsOf, type CanvasNodeBox, type CanvasPort } from './geometry';
import { at, toneStyle } from './tone';
import styles from './CanvasNode.module.css';

/**
 * card: a plate; trigger: a capsule, square on the left, round on the right; pill: a capsule round at both ends; gap: a
 * red dashed box that stands for something missing on a path.
 */
type CanvasNodeShape = 'card' | 'trigger' | 'pill' | 'gap';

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
  selected?: boolean;
  /** Icon and text. */
  children?: ReactNode;
}

function Ports({ side, list }: { side: 'in' | 'out'; list: CanvasPort[] }) {
  return list.map((p, i) => (
    <i
      key={p.id}
      className={styles.port}
      data-side={side}
      data-port={p.id}
      data-tone={p.tone}
      title={p.label}
      style={{ top: p.y == null ? `${(100 * (i + 1)) / (list.length + 1)}%` : `${p.y}px`, ...toneStyle(p.tone) }}
    />
  ));
}

export function CanvasNode({ id, x, y, w, h, ports, state = 'off', shape = 'card', badge, label, selected, children }: CanvasNodeProps) {
  const p = portsOf({ id, x, y, w, h, ports });
  return (
    <button
      type="button"
      className={styles.node}
      data-node={id}
      data-state={state}
      data-shape={shape}
      aria-label={label}
      aria-pressed={!!selected}
      style={{ transform: at({ x, y }), width: w, height: h, '--nh': `${h}px` } as CSSProperties}
    >
      <Ports side="in" list={p.in} />
      {children}
      {badge != null && (
        <span className={styles.badge} data-badge="">
          {badge}
        </span>
      )}
      <Ports side="out" list={p.out} />
    </button>
  );
}
