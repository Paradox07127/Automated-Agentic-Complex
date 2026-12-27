import type { CSSProperties, ReactNode } from 'react';
import { portsOf, type CanvasNodeBox, type CanvasPort } from './geometry';
import { CanvasMark } from './CanvasMark';
import { at, toneStyle } from './tone';
import styles from './CanvasNode.module.css';

/**
 * card: a plate; trigger: a capsule, square on the left, round on the right; pill: a capsule round at both ends; gap: a
 * red dashed box that stands for something missing on a path.
 */
type CanvasNodeShape = 'card' | 'trigger' | 'pill' | 'gap';

/** A node on the canvas: a button at world position x, y of size w × h; the caller draws what is inside. */
export interface CanvasNodeProps extends CanvasNodeBox {
  label: string;
  /** lit (on; a pill's ring turns yellow), off (grey), lock (a prerequisite is missing), and a tree's warn and wait; off when not given. */
  state?: CanvasNodeBox['state'];
  shape?: CanvasNodeShape;
  badge?: ReactNode;
  selected?: boolean;
  /** A tree's: its state mark in place of the ports; near: linked to the node pointed at or picked; far: apart from the one pointed at. */
  tree?: boolean;
  near?: boolean;
  far?: boolean;
  children?: ReactNode;
}

function Ports({ side, list }: { side: 'in' | 'out'; list: CanvasPort[] }) {
  return list.map((p, i) => (
    <i
      key={p.id}
      className={styles.port}
      data-side={side}
      data-tone={p.tone}
      title={p.label}
      style={{ top: p.y == null ? `${(100 * (i + 1)) / (list.length + 1)}%` : `${p.y}px`, ...toneStyle(p.tone) }}
    />
  ));
}

export function CanvasNode({ id, x, y, w, h, ports, state = 'off', shape = 'card', badge, label, selected, tree, near, far, children }: CanvasNodeProps) {
  const p = portsOf({ id, x, y, w, h, ports });
  return (
    <button
      type="button"
      className={styles.node}
      data-node={id}
      data-state={state}
      data-shape={shape}
      data-near={near || undefined}
      data-far={far || undefined}
      aria-label={label}
      aria-pressed={!!selected}
      style={{ transform: at({ x, y }), width: w, height: h, '--nh': `${h}px` } as CSSProperties}
    >
      {!tree && <Ports side="in" list={p.in} />}
      {children}
      {badge != null && (
        <span className={styles.badge}>
          {badge}
        </span>
      )}
      {tree ? <CanvasMark state={state} /> : <Ports side="out" list={p.out} />}
      {tree && selected && <i className={styles.brackets} />}
    </button>
  );
}
