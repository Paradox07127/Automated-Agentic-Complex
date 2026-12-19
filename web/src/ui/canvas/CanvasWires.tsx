import { useId, type ReactNode } from 'react';
import type { CanvasWireGeom, CanvasWireState } from './geometry';
import { at } from './tone';
import styles from './CanvasWires.module.css';

/** One SVG layer of wires with an arrowhead where a wire meets a node, and each wire's slot (a label) at its midpoint. */
export interface CanvasWiresProps {
  wires: CanvasWireGeom[];
  /** Slot content by wire id (`from>to`). */
  slots?: ReadonlyMap<string, ReactNode>;
  /** Wire ids drawn bold for the selected node. */
  hot: ReadonlySet<string>;
}

const STATES: CanvasWireState[] = ['lit', 'off', 'missing'];

/** Slot centre: the wire's midpoint, the slot centred on it. */
export const slotAt = (w: Pick<CanvasWireGeom, 'mid'>) => `${at(w.mid)} translate(-50%, -50%)`;

export function CanvasWires({ wires, slots, hot }: CanvasWiresProps) {
  const id = useId();
  const marker = (s: CanvasWireState) => `${id}-${s}`;
  return (
    <>
      <svg className={styles.svg} aria-hidden="true">
        <defs>
          {STATES.map((s) => (
            <marker key={s} id={marker(s)} className={styles.arrow} data-state={s} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
              <path d="M0,0 L8,4 L0,8 z" />
            </marker>
          ))}
        </defs>
        {wires.map((w) => (
          <path
            key={w.id}
            className={styles.wire}
            data-wire={w.id}
            data-state={w.state}
            data-hot={hot.has(w.id) || undefined}
            d={w.d}
            markerEnd={w.arrow ? `url(#${marker(w.state)})` : undefined}
          />
        ))}
      </svg>
      {wires.map((w) =>
        slots?.has(w.id) ? (
          <span key={w.id} className={styles.slot} data-wire={w.id} data-state={w.state} data-hot={hot.has(w.id) || undefined} style={{ transform: slotAt(w) }}>
            {slots.get(w.id)}
          </span>
        ) : null,
      )}
    </>
  );
}
