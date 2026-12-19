import type { ReactNode } from 'react';
import type { CanvasWireGeom } from './geometry';
import { at, toneStyle } from './tone';
import styles from './CanvasWires.module.css';

/** One SVG layer of wires, each ending on its port, and each wire's slot (a label) at its midpoint. */
export interface CanvasWiresProps {
  wires: CanvasWireGeom[];
  /** Slot content by wire id (`from>to`). */
  slots?: ReadonlyMap<string, ReactNode>;
  /** Wire ids drawn bold for the selected node. */
  hot: ReadonlySet<string>;
  /** The selected wire's id. */
  picked?: string | null;
}

/** Slot centre: the wire's midpoint, the slot centred on it. */
export const slotAt = (w: Pick<CanvasWireGeom, 'mid'>) => `${at(w.mid)} translate(-50%, -50%)`;

/** A lit wire takes its tone; every other state has one colour. */
const toneOf = (w: CanvasWireGeom) => (w.state === 'lit' ? w.tone : undefined);

export function CanvasWires({ wires, slots, hot, picked }: CanvasWiresProps) {
  return (
    <>
      <svg className={styles.svg} aria-hidden="true">
        {wires.map((w) => (
          <path
            key={w.id}
            className={styles.wire}
            data-wire={w.id}
            data-state={w.state}
            data-tone={toneOf(w)}
            data-hot={hot.has(w.id) || undefined}
            data-picked={w.id === picked || undefined}
            style={toneStyle(toneOf(w))}
            d={w.d}
          />
        ))}
      </svg>
      {wires.map((w) =>
        slots?.has(w.id) ? (
          <span
            key={w.id}
            className={styles.slot}
            data-slot=""
            data-wire={w.id}
            data-state={w.state}
            data-tone={toneOf(w)}
            data-hot={hot.has(w.id) || undefined}
            style={{ ...toneStyle(toneOf(w)), transform: slotAt(w) }}
          >
            {slots.get(w.id)}
          </span>
        ) : null,
      )}
    </>
  );
}

/**
 * Wide transparent strokes that click and focus a labelled wire. The canvas puts them after the nodes, so Tab reaches
 * nodes first, and paints them under every other layer, so a port at a wire's end stays on top.
 */
export function CanvasWireHits({ wires, picked }: { wires: CanvasWireGeom[]; picked: string | null }) {
  const named = wires.filter((w) => w.label);
  if (named.length === 0) return null;
  return (
    <svg className={styles.hits}>
      {named.map((w) => (
        <path key={w.id} className={styles.hit} data-wire={w.id} data-hit="" d={w.d} tabIndex={0} role="button" aria-label={w.label} aria-pressed={w.id === picked} />
      ))}
    </svg>
  );
}
