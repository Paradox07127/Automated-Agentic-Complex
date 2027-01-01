import { Fragment, useCallback, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useAway, usePopupLayer } from '../popup';
import type { CanvasLegendItem } from './Canvas';
import { CanvasMark } from './CanvasMark';
import { CanvasPipes } from './CanvasWires';
import type { CanvasNodeState, CanvasWireState } from './geometry';
import wires from './CanvasWires.module.css';
import styles from './CanvasLegendKey.module.css';

/** A tree's node, join, wire or link, as its legend shows it. */
export function CanvasLegendSample({ mark }: { mark: CanvasLegendItem['mark'] }) {
  if (mark.startsWith('node:')) return <CanvasMark state={mark.slice(5) as CanvasNodeState} />;
  if (mark === 'join') return <i className={styles.join} />;
  return (
    <svg className={styles.line} viewBox="0 0 30 16">
      {mark === 'link' ? <path className={wires.link} d="M0 8H30" /> : <CanvasPipes state={mark as CanvasWireState} wires={[{ d: 'M0 8H30', cap: 'M24 8H30' }]} />}
    </svg>
  );
}

/** From the open legend to its key and to the window's edge. */
const GAP = 10, EDGE = 8;

/** A legend as a round key that opens it over the page, where the canvas's box does not cut it; `mark` draws an entry's sample. */
export function CanvasLegendKey({ items, mark }: { items: CanvasLegendItem[]; mark: (it: CanvasLegendItem) => ReactNode }) {
  const { t } = useTranslation('ui');
  const [open, setOpen] = useState(false);
  const key = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLSpanElement>(null);
  const place = useCallback(() => {
    const r = key.current!.getBoundingClientRect(), { offsetWidth: w, offsetHeight: h } = list.current!, top = r.top - GAP - h;
    // Above the key; beside it where a low window has no room for the whole of it there.
    return top >= EDGE ? { left: r.right - w, top } : { left: Math.max(EDGE, r.left - GAP - w), top: Math.max(EDGE, r.bottom - h) };
  }, []);
  const layer = usePopupLayer(open, key, place);
  useAway(open, () => setOpen(false), [key, list], key);
  return (
    <>
      <button ref={key} type="button" className={styles.key} aria-label={t('canvas.legend')} aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>i</span>
      </button>
      {open && createPortal(
        // `data-dock`: a press on it is none on the canvas.
        <span ref={list} className={styles.list} role="group" aria-label={t('canvas.legend')} data-dock="" data-theme={layer?.theme} style={layer?.place}>
          {items.map((it) => (
            <Fragment key={it.mark}>
              {it.sep && <hr />}
              <span className={styles.entry}>
                {mark(it)}
                <span>{it.label}</span>
              </span>
            </Fragment>
          ))}
        </span>,
        document.body,
      )}
    </>
  );
}
