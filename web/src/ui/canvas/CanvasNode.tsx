import type { ReactNode } from 'react';
import { portsOf, type CanvasNodeBox, type CanvasPort } from './geometry';
import { at, toneStyle } from './tone';
import styles from './CanvasNode.module.css';

/** A node on the canvas: a button at world position x, y of size w × h; the caller draws what is inside. */
export interface CanvasNodeProps extends CanvasNodeBox {
  /** Accessible name. */
  label: string;
  /** lit (on), off (grey), lock (a prerequisite is missing); off when not given. */
  state?: CanvasNodeBox['state'];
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
      style={{ top: `${(100 * (i + 1)) / (list.length + 1)}%`, ...toneStyle(p.tone) }}
    />
  ));
}

export function CanvasNode({ id, x, y, w, h, ports, state = 'off', label, selected, linkable, children }: CanvasNodeProps) {
  const p = portsOf({ id, x, y, w, h, ports });
  return (
    <button
      type="button"
      className={styles.node}
      data-node={id}
      data-state={state}
      aria-label={label}
      aria-pressed={!!selected}
      style={{ transform: at({ x, y }), width: w, height: h }}
    >
      <Ports side="in" list={p.in} linkable={linkable} />
      {children}
      <Ports side="out" list={p.out} linkable={linkable} />
    </button>
  );
}
