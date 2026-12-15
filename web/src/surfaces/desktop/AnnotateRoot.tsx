import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import type { AnnotateOverlayState, PageAnnotation, Rect } from '../../bridge/protocol';
import { IconBtn } from '../../ui';
import { fxCalm } from '../../ui/fx/motion';
import { useRegions } from './hooks/useRegions';
import styles from './AnnotateRoot.module.css';

/** Room between a ring and what it circles. */
const RING_PAD = 6;
/** Room between an arrow's tip and the rect. */
const ARROW_GAP = 4;
const ARROW_HEAD = 12;
const ARROW_ANGLE = (28 * Math.PI) / 180;
const POINTER_R = 6;
const LABEL_GAP = 8;
/** How far past its rect the pointer still counts as over an annotation. */
const HOVER_PAD = 16;
/** Half the round close button. */
const CLOSE_HALF = 12;

type Point = { x: number; y: number };

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));
const center = (r: Rect): Point => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });

/** The arrow from `from` to the edge of `r` facing it, with its head; from inside `r` it ends at the centre. */
function arrowPath(from: Point, r: Rect): string {
  const c = center(r), dx = from.x - c.x, dy = from.y - c.y, len = Math.hypot(dx, dy);
  if (len === 0) return `M ${c.x} ${c.y}`;
  const ux = dx / len, uy = dy / len;
  const t = Math.min(dx ? r.width / 2 / Math.abs(dx) : Infinity, dy ? r.height / 2 / Math.abs(dy) : Infinity);
  const tip = t >= 1 ? c : { x: c.x + dx * t + ux * ARROW_GAP, y: c.y + dy * t + uy * ARROW_GAP };
  const head = (a: number) => {
    const cos = Math.cos(a), sin = Math.sin(a);
    return `${tip.x + (ux * cos - uy * sin) * ARROW_HEAD} ${tip.y + (ux * sin + uy * cos) * ARROW_HEAD}`;
  };
  return `M ${from.x} ${from.y} L ${tip.x} ${tip.y} M ${head(ARROW_ANGLE)} L ${tip.x} ${tip.y} L ${head(-ARROW_ANGLE)}`;
}

/** Beside `r` on the first side where a `w`×`h` label stays in the page (right, left, below, above), kept inside it. */
function labelPosition(r: Rect, w: number, h: number) {
  const vw = window.innerWidth, vh = window.innerHeight;
  const midX = r.x + r.width / 2 - w / 2, midY = r.y + r.height / 2 - h / 2;
  const sides = [
    { left: r.x + r.width + LABEL_GAP, top: midY },
    { left: r.x - LABEL_GAP - w, top: midY },
    { left: midX, top: r.y + r.height + LABEL_GAP },
    { left: midX, top: r.y - LABEL_GAP - h },
  ];
  const p = sides.find((s) => s.left >= 0 && s.top >= 0 && s.left + w <= vw && s.top + h <= vh) ?? sides[0]!;
  return { left: clamp(p.left, 0, vw - w), top: clamp(p.top, 0, vh - h) };
}

const within = (r: Rect, p: Point, pad: number) =>
  p.x >= r.x - pad && p.y >= r.y - pad && p.x <= r.x + r.width + pad && p.y <= r.y + r.height + pad;

function Shape({ a, calm }: { a: PageAnnotation; calm: boolean }) {
  const r = a.rect, line = calm ? styles.line : `${styles.line} ${styles.draw}`;
  const timing = { '--draw-ms': `${a.drawMs}ms` } as CSSProperties;
  switch (a.kind) {
    case 'box':
      return <rect className={`${line} ${styles.box}`} style={timing} pathLength={1} x={r.x} y={r.y} width={r.width} height={r.height} />;
    case 'ring': {
      const c = center(r);
      return <ellipse className={line} style={timing} pathLength={1} cx={c.x} cy={c.y} rx={r.width / 2 + RING_PAD} ry={r.height / 2 + RING_PAD} />;
    }
    case 'arrow':
      return a.from ? <path className={line} style={timing} pathLength={1} d={arrowPath(a.from, r)} /> : null;
    case 'pointer': {
      const c = center(r), from = a.from ?? c;
      const fly = { ...timing, '--dx': `${from.x - c.x}px`, '--dy': `${from.y - c.y}px` } as CSSProperties;
      return (
        <g className={calm ? undefined : styles.fly} style={fly}>
          <circle className={styles.dot} cx={c.x} cy={c.y} r={POINTER_R} />
        </g>
      );
    }
    case 'label':
      return null;
  }
}

/** The text pill beside the annotation, shown once its line is drawn. */
function Label({ a, calm }: { a: PageAnnotation; calm: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && (el.offsetWidth !== size.w || el.offsetHeight !== size.h)) setSize({ w: el.offsetWidth, h: el.offsetHeight });
  });
  const style = { ...labelPosition(a.rect, size.w, size.h), '--draw-ms': `${a.kind === 'label' ? 0 : a.drawMs}ms` } as CSSProperties;
  return (
    <span ref={ref} className={calm ? styles.label : `${styles.label} ${styles.fade}`} style={style} data-kind={a.kind === 'label' ? 'label' : undefined}>
      {a.text}
    </span>
  );
}

/** `stack.html#/annotate`: her annotations over other apps' windows (box, ring, arrow, label, pointer), drawn in as they
 *  appear. Native covers her screen with the page while she has any and lets clicks through; the pointer over one shows its
 *  close button, the only part that takes a click. */
export function AnnotateRoot() {
  const { t } = useTranslation('surfaces');
  const ref = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<AnnotateOverlayState>({ annotations: [] });
  const [pointer, setPointer] = useState<Point | null>(null);
  const [calm] = useState(fxCalm);
  useEffect(() => getBridge().annotate.onState(setState), []);
  useEffect(() => {
    const move = (e: MouseEvent) => setPointer({ x: e.clientX, y: e.clientY });
    const leave = () => setPointer(null);
    window.addEventListener('mousemove', move);
    document.documentElement.addEventListener('mouseleave', leave);
    return () => {
      window.removeEventListener('mousemove', move);
      document.documentElement.removeEventListener('mouseleave', leave);
    };
  }, []);
  useRegions(ref);

  const list = state.annotations;
  // The one drawn last is on top.
  const hovered = pointer ? list.findLast((a) => within(a.rect, pointer, HOVER_PAD)) : undefined;
  const corner = hovered && {
    left: clamp(hovered.rect.x + hovered.rect.width, CLOSE_HALF, window.innerWidth - CLOSE_HALF),
    top: clamp(hovered.rect.y, CLOSE_HALF, window.innerHeight - CLOSE_HALF),
  };
  return (
    <div ref={ref} className={styles.root} data-theme="dark">
      <svg className={styles.layer} aria-hidden="true">
        {list.map((a) => (
          <g key={`${a.id}:${a.kind}`} data-kind={a.kind}>
            <Shape a={a} calm={calm} />
          </g>
        ))}
      </svg>
      {list.map((a) => a.text !== undefined && <Label key={`${a.id}:${a.kind}`} a={a} calm={calm} />)}
      {hovered && (
        <span className={styles.close} style={corner} data-region>
          <IconBtn icon="close" shape="round" label={t('annotate.close')} onClick={() => void getBridge().annotate.dismiss(hovered.id).catch(() => {})} />
        </span>
      )}
    </div>
  );
}
