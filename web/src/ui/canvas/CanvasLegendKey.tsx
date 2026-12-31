import { Fragment, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useAway } from '../popup';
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

/** A legend as a round key that opens it over the canvas; `mark` draws an entry's sample. */
export function CanvasLegendKey({ items, mark }: { items: CanvasLegendItem[]; mark: (it: CanvasLegendItem) => ReactNode }) {
  const { t } = useTranslation('ui');
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const key = useRef<HTMLButtonElement>(null);
  useAway(open, () => setOpen(false), [box], key);
  return (
    <span ref={box} className={styles.box}>
      <button ref={key} type="button" className={styles.key} aria-label={t('canvas.legend')} aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>i</span>
      </button>
      {open && (
        <span className={styles.list} role="group" aria-label={t('canvas.legend')}>
          {items.map((it) => (
            <Fragment key={it.mark}>
              {it.sep && <hr />}
              <span className={styles.entry}>
                {mark(it)}
                <span>{it.label}</span>
              </span>
            </Fragment>
          ))}
        </span>
      )}
    </span>
  );
}
