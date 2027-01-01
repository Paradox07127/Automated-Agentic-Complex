import { useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { clamp } from '../../../protocol/ui-bridge/values.mts';
import { tidy, TypeIn } from './fieldParts';
import styles from './OrbitPad.module.css';

export interface OrbitAxis {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  defaultValue: number;
  format: (v: number) => string;
}

export interface OrbitPadProps {
  label: string;
  x: OrbitAxis;
  y: OrbitAxis;
  onChange: (x: number, y: number) => void | Promise<unknown>;
  /** Each pair of a drag; the last is the one it ends with, or the one it began from when it is cancelled. */
  onDrag?: ((x: number, y: number) => void) | undefined;
}

const keep = (a: OrbitAxis, v: number) => tidy(clamp(v, a.min, a.max));

/** The axis value nearest to `t` in −1…1. */
function valueAt(a: OrbitAxis, t: number): number {
  const raw = ((clamp(t, -1, 1) + 1) / 2) * (a.max - a.min);
  return keep(a, a.min + Math.round(raw / a.step) * a.step);
}

const posOf = (a: OrbitAxis, v: number) => clamp(((v - a.min) / (a.max - a.min)) * 2 - 1, -1, 1);

/** One step from `v` toward `dir` (±1). */
function stepFrom(a: OrbitAxis, v: number, dir: number): number {
  const i = tidy((v - a.min) / a.step);
  return keep(a, a.min + (dir > 0 ? Math.floor(i) + 1 : Math.ceil(i) - 1) * a.step);
}

// The axes span a square; the disc shows it squeezed round (elliptical grid mapping) so each corner sits on the rim.
const toDisc = (x: number, y: number) => ({ u: x * Math.sqrt(1 - (y * y) / 2), v: y * Math.sqrt(1 - (x * x) / 2) });

function fromDisc(u: number, v: number) {
  const r = Math.hypot(u, v);
  if (r > 1) {
    u /= r;
    v /= r;
  }
  const s = 2 * Math.SQRT2;
  const a = 2 + u * u - v * v;
  const b = 2 - u * u + v * v;
  return {
    x: clamp(0.5 * Math.sqrt(Math.max(0, a + s * u)) - 0.5 * Math.sqrt(Math.max(0, a - s * u)), -1, 1),
    y: clamp(0.5 * Math.sqrt(Math.max(0, b + s * v)) - 0.5 * Math.sqrt(Math.max(0, b - s * v)), -1, 1),
  };
}

/** Where (x, y) sits on the disc, in % from the top left. */
function at(x: OrbitAxis, y: OrbitAxis, vx: number, vy: number) {
  const { u, v } = toDisc(posOf(x, vx), posOf(y, vy));
  return { left: `${50 + u * 50}%`, top: `${50 - v * 50}%` };
}

/** One axis's reading: a typed value is kept in range (with stops, the nearest stop). */
function Reading({ a, v, onCommit }: { a: OrbitAxis; v: number; onCommit: (v: number) => void }) {
  return (
    <TypeIn value={v} text={a.format(v)} label={a.label} min={a.min} max={a.max} className={styles.value} editClassName={styles.edit} onCommit={(n) => onCommit(keep(a, n))}>
      {a.format(v)}
    </TypeIn>
  );
}

const KEYS: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };

export function OrbitPad({ label, x, y, onChange, onDrag }: OrbitPadProps) {
  const { t } = useTranslation('ui');
  const disc = useRef<HTMLDivElement>(null);
  // Measured once per drag: the disc does not move while dragged.
  const box = useRef<DOMRect | null>(null);
  // The pair being dragged and the pointer that drags it, then the pair asked last until its answer settles.
  const [drag, setDrag] = useState<{ x: number; y: number; id: number } | null>(null);
  const [held, setHeld] = useState<{ x: number; y: number } | null>(null);
  const asks = useRef(0);
  const cur = drag ?? held ?? { x: x.value, y: y.value };

  const commit = (nx: number, ny: number) => {
    const was = held ?? { x: x.value, y: y.value };
    if (nx === was.x && ny === was.y) return;
    const k = ++asks.current;
    setHeld({ x: nx, y: ny });
    const done = () => k === asks.current && setHeld(null);
    const r = onChange(nx, ny);
    if (r) void r.then(done, done);
    else done();
  };

  const read = (e: PointerEvent) => {
    const b = box.current!;
    const r = b.width / 2;
    const p = fromDisc((e.clientX - b.left - r) / r, -(e.clientY - b.top - r) / r);
    return { x: valueAt(x, p.x), y: valueAt(y, p.y), id: e.pointerId };
  };

  const to = (p: { x: number; y: number; id: number }) => {
    setDrag(p);
    onDrag?.(p.x, p.y);
  };
  const drags = (e: PointerEvent) => drag?.id === e.pointerId;
  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || drag) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    box.current = disc.current!.getBoundingClientRect();
    to(read(e));
  };
  const move = (e: PointerEvent) => drags(e) && to(read(e));
  const up = (e: PointerEvent) => {
    if (!drags(e)) return;
    const p = read(e);
    onDrag?.(p.x, p.y);
    setDrag(null);
    commit(p.x, p.y);
  };
  const cancel = (e: PointerEvent) => {
    if (!drags(e)) return;
    const was = held ?? { x: x.value, y: y.value };
    onDrag?.(was.x, was.y);
    setDrag(null);
  };

  const key = (e: KeyboardEvent) => {
    const d = KEYS[e.key];
    if (!d) return;
    e.preventDefault();
    if (drag) return;
    commit(d[0] ? stepFrom(x, cur.x, d[0]) : cur.x, d[1] ? stepFrom(y, cur.y, d[1]) : cur.y);
  };

  const dot = at(x, y, cur.x, cur.y);
  const home = at(x, y, x.defaultValue, y.defaultValue);
  const valueText = t('orbitPad.valueText', { x: x.label, xValue: x.format(cur.x), y: y.label, yValue: y.format(cur.y) });
  return (
    <span className={styles.pad} data-stub="OrbitPad">
      <span className={styles.read}>
        <span aria-hidden="true">{x.label}</span>
        <Reading a={x} v={cur.x} onCommit={(nx) => commit(nx, cur.y)} />
        <span aria-hidden="true">{y.label}</span>
        <Reading a={y} v={cur.y} onCommit={(ny) => commit(cur.x, ny)} />
      </span>
      <div
        ref={disc}
        className={styles.disc}
        role="slider"
        tabIndex={0}
        aria-label={label}
        aria-valuemin={x.min}
        aria-valuemax={x.max}
        aria-valuenow={cur.x}
        aria-valuetext={valueText}
        title={t('orbitPad.hint')}
        data-dragging={drag ? '' : undefined}
        style={{ '--dot-x': dot.left, '--dot-y': dot.top } as CSSProperties}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={cancel}
        onLostPointerCapture={cancel}
        onDoubleClick={() => commit(x.defaultValue, y.defaultValue)}
        onKeyDown={key}
      >
        <i className={styles.rim} aria-hidden="true" />
        <i className={styles.home} style={home} aria-hidden="true" />
        <i className={styles.dot} aria-hidden="true" />
      </div>
    </span>
  );
}
