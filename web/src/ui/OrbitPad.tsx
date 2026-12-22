import { useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { clamp } from '../../../protocol/ui-bridge/values.mts';
import { tidy, TypeIn } from './fieldParts';
import styles from './OrbitPad.module.css';

/** 方向球的一根轴：连续取值（min–max，按 step），或给了 stops 时只取这些值。 */
export interface OrbitAxis {
  /** 读数和读屏里的名字，例如「水平」 */
  label: string;
  value: number;
  min: number;
  max: number;
  /** 连续取值的步长，默认 1 */
  step?: number;
  /** 只取这些值，拖动和方向键吸附到最近的一个 */
  stops?: readonly number[];
  /** 双击归位到的值，球上画一个空心圈 */
  defaultValue: number;
  /** 读数文字，默认数字本身 */
  format?: (v: number) => string;
}

/** 方向球：圆盘上拖动圆点同时改两根轴（x 小值在左，y 大值在上），双击归位，方向键一次走一步；role=slider。
 *  左侧读数点开可输入范围内任意值（有 stops 时取最近的一个）。 */
export interface OrbitPadProps {
  /** 读屏名称 */
  label: string;
  x: OrbitAxis;
  y: OrbitAxis;
  disabled?: boolean;
  /** 松手、方向键、双击归位时给出新的一对值；拖动途中只移动圆点。返回 Promise 时，结算前圆点停在给出的位置。 */
  onChange: (x: number, y: number) => void | Promise<unknown>;
}


/** The index of the stop nearest to `v`. */
const nearest = (stops: readonly number[], v: number) => stops.reduce((best, s, k) => (Math.abs(s - v) < Math.abs(stops[best]! - v) ? k : best), 0);

/** `v` kept in range: with stops, the nearest stop. */
function snap(a: OrbitAxis, v: number): number {
  const c = clamp(v, a.min, a.max);
  return a.stops?.length ? a.stops[nearest(a.stops, c)]! : tidy(c);
}

/** The axis value nearest to `t` in −1…1. */
function valueAt(a: OrbitAxis, t: number): number {
  const raw = a.min + ((clamp(t, -1, 1) + 1) / 2) * (a.max - a.min);
  const step = a.step ?? 1;
  return snap(a, a.stops?.length ? raw : a.min + Math.round((raw - a.min) / step) * step);
}

const posOf = (a: OrbitAxis, v: number) => (a.max > a.min ? clamp(((v - a.min) / (a.max - a.min)) * 2 - 1, -1, 1) : 0);

/** One step from `v` toward `dir` (±1). */
function stepFrom(a: OrbitAxis, v: number, dir: number): number {
  if (a.stops?.length) {
    const ahead = a.stops.filter((s) => (s - v) * dir > 0);
    return ahead.length ? (dir > 0 ? Math.min(...ahead) : Math.max(...ahead)) : v;
  }
  const step = a.step ?? 1;
  const i = tidy((v - a.min) / step);
  return tidy(clamp(a.min + (dir > 0 ? Math.floor(i) + 1 : Math.ceil(i) - 1) * step, a.min, a.max));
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

const text = (a: OrbitAxis, v: number) => a.format?.(v) ?? String(v);

/** One axis's reading: a typed value is kept in range (with stops, the nearest stop). */
function Reading({ a, v, disabled, onCommit }: { a: OrbitAxis; v: number; disabled?: boolean; onCommit: (v: number) => void }) {
  return (
    <TypeIn value={v} text={text(a, v)} label={a.label} min={a.min} max={a.max} disabled={disabled} className={styles.value} editClassName={styles.edit} onCommit={(n) => onCommit(snap(a, n))}>
      {text(a, v)}
    </TypeIn>
  );
}

/** How long a click waits for a second one: Windows' default double-click time. */
const DOUBLE_CLICK_MS = 500;

const KEYS: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };

export function OrbitPad({ label, x, y, disabled, onChange }: OrbitPadProps) {
  const { t } = useTranslation('ui');
  const disc = useRef<HTMLDivElement>(null);
  // Measured once per drag: the disc does not move while dragged.
  const box = useRef<DOMRect | null>(null);
  // The pair being dragged, then the pair asked last until its answer settles.
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  const [held, setHeld] = useState<{ x: number; y: number } | null>(null);
  // A click's pair, shown while it waits to see whether a double click follows.
  const [aim, setAim] = useState<{ x: number; y: number } | null>(null);
  const pressed = useRef<{ x: number; y: number } | null>(null);
  const clickWait = useRef<ReturnType<typeof setTimeout>>(undefined);
  const asks = useRef(0);
  const cur = drag ?? aim ?? held ?? { x: x.value, y: y.value };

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
  const latest = useRef(commit);
  latest.current = commit;
  // Any later press, key or typed value replaces a click still waiting.
  const dropClick = () => {
    clearTimeout(clickWait.current);
    setAim(null);
  };

  const read = (e: PointerEvent) => {
    const b = box.current!;
    const r = b.width / 2;
    const p = fromDisc((e.clientX - b.left - r) / r, -(e.clientY - b.top - r) / r);
    return { x: valueAt(x, p.x), y: valueAt(y, p.y) };
  };

  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (disabled || e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    box.current = disc.current!.getBoundingClientRect();
    dropClick();
    const p = read(e);
    pressed.current = p;
    setDrag(p);
  };
  const move = (e: PointerEvent) => drag && setDrag(read(e));
  const up = (e: PointerEvent) => {
    if (!drag) return;
    const p = read(e);
    setDrag(null);
    if (p.x !== pressed.current?.x || p.y !== pressed.current.y) {
      commit(p.x, p.y);
      return;
    }
    // A click waits out a double click's second press, which goes home instead; pointer events carry no click count.
    setAim(p);
    clickWait.current = setTimeout(() => {
      setAim(null);
      latest.current(p.x, p.y);
    }, DOUBLE_CLICK_MS);
  };
  const goHome = () => {
    if (disabled) return;
    dropClick();
    commit(x.defaultValue, y.defaultValue);
  };

  const key = (e: KeyboardEvent) => {
    const d = KEYS[e.key];
    if (!d || disabled) return;
    e.preventDefault();
    dropClick();
    commit(d[0] ? stepFrom(x, cur.x, d[0]) : cur.x, d[1] ? stepFrom(y, cur.y, d[1]) : cur.y);
  };

  const dot = at(x, y, cur.x, cur.y);
  const home = at(x, y, x.defaultValue, y.defaultValue);
  const grid = x.stops?.length && y.stops?.length ? x.stops.flatMap((sx) => y.stops!.map((sy) => ({ k: `${sx}/${sy}`, ...at(x, y, sx, sy) }))) : [];
  const valueText = t('orbitPad.valueText', { x: x.label, xValue: text(x, cur.x), y: y.label, yValue: text(y, cur.y) });
  return (
    <span className={styles.pad} data-stub="OrbitPad" data-disabled={disabled || undefined}>
      <span className={styles.read}>
        <span aria-hidden="true">{x.label}</span>
        <Reading a={x} v={cur.x} disabled={disabled} onCommit={(nx) => { dropClick(); commit(nx, cur.y); }} />
        <span aria-hidden="true">{y.label}</span>
        <Reading a={y} v={cur.y} disabled={disabled} onCommit={(ny) => { dropClick(); commit(cur.x, ny); }} />
      </span>
      <div
        ref={disc}
        className={styles.disc}
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={label}
        aria-valuemin={x.min}
        aria-valuemax={x.max}
        aria-valuenow={cur.x}
        aria-valuetext={valueText}
        aria-disabled={disabled || undefined}
        title={disabled ? undefined : t('orbitPad.hint')}
        data-dragging={drag ? '' : undefined}
        style={{ '--dot-x': dot.left, '--dot-y': dot.top } as CSSProperties}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={() => setDrag(null)}
        onDoubleClick={goHome}
        onKeyDown={key}
      >
        <i className={styles.rim} aria-hidden="true" />
        {grid.map((g) => (
          <i key={g.k} className={styles.stop} style={{ left: g.left, top: g.top }} aria-hidden="true" />
        ))}
        <i className={styles.home} style={home} aria-hidden="true" />
        <i className={styles.dot} aria-hidden="true" />
      </div>
    </span>
  );
}
