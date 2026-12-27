import type { ReactNode } from 'react';
import type { CanvasWireGeom, CanvasWireState } from './geometry';
import { at, toneStyle } from './tone';
import styles from './CanvasWires.module.css';

/** A pipe from the outside in; the glow is a lit or blocked one's, the shine a lit one's. */
const LAYERS = ['glow', 'shell', 'core', 'shine', 'cap'] as const;

/**
 * A tree's wires of one state as pipes. Each layer is drawn for all of them before the next, so where they branch their
 * insides run into one.
 */
export function CanvasPipes({ state, wires, far }: { state: CanvasWireState; wires: Array<Pick<CanvasWireGeom, 'd' | 'cap'> & { id?: string }>; far?: boolean }) {
  return (
    <g className={styles.pipes} data-state={state} data-far={far || undefined}>
      {LAYERS.filter((l) => (l !== 'glow' || state === 'lit' || state === 'wait') && (l !== 'shine' || state === 'lit')).map((l) => (
        <g key={l} data-layer={l}>
          {wires.map((w, i) => (l === 'cap' && !w.cap ? null : <path key={w.id ?? i} data-wire={w.id} data-layer={l} d={l === 'cap' ? w.cap : w.d} />))}
        </g>
      ))}
    </g>
  );
}

/** Of two pipes on one stretch the later state lies on top. */
const PIPES: readonly CanvasWireState[] = ['off', 'ready', 'wait', 'lit'];

/** One SVG layer of wires, each ending on its port, and each wire's slot (a label) at its midpoint. */
export interface CanvasWiresProps {
  tree: boolean;
  wires: CanvasWireGeom[];
  slots?: ReadonlyMap<string, ReactNode>;
  hot: ReadonlySet<string>;
  picked?: string | null;
  /** A tree's: the dashed lines to what goes with the node pointed at or picked, and whether the wires that are not hot step back. */
  link?: string;
  dim?: boolean;
}

export const slotAt = (w: Pick<CanvasWireGeom, 'mid'>) => `${at(w.mid)} translate(-50%, -50%)`;

/** A lit wire takes its tone; every other state has one colour. */
const toneOf = (w: CanvasWireGeom) => (w.state === 'lit' ? w.tone : undefined);

export function CanvasWires({ tree, wires, slots, hot, picked, link, dim }: CanvasWiresProps) {
  const isFar = (w: CanvasWireGeom) => dim === true && !hot.has(w.id);
  return (
    <>
      <svg className={styles.svg} aria-hidden="true">
        {tree && [true, false].flatMap((far) => PIPES.map((state) => {
          const some = wires.filter((w) => w.state === state && isFar(w) === far);
          return some.length > 0 && <CanvasPipes key={`${far}${state}`} state={state} wires={some} far={far} />;
        }))}
        {!tree && wires.map((w) => (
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
        {link && <path className={styles.link} data-link="" d={link} />}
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
