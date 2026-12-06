import { useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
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

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** The index of the stop nearest to `v`. */
const nearest = (stops: readonly number[], v: number) => stops.reduce((best, s, k) => (Math.abs(s - v) < Math.abs(stops[best]! - v) ? k : best), 0);

/** The axis value nearest to `t` in −1…1. */
function valueAt(a: OrbitAxis, t: number): number {
  const raw = a.min + ((clamp(t, -1, 1) + 1) / 2) * (a.max - a.min);
  if (a.stops?.length) return a.stops[nearest(a.stops, raw)]!;
  const step = a.step ?? 1;
  return Number(clamp(a.min + Math.round((raw - a.min) / step) * step, a.min, a.max).toFixed(6));
}

const posOf = (a: OrbitAxis, v: number) => (a.max > a.min ? clamp(((v - a.min) / (a.max - a.min)) * 2 - 1, -1, 1) : 0);

/** One step from `v` toward `dir` (±1). */
function stepFrom(a: OrbitAxis, v: number, dir: number): number {
  if (a.stops?.length) {
    const ahead = a.stops.filter((s) => (s - v) * dir > 0);
    return ahead.length ? (dir > 0 ? Math.min(...ahead) : Math.max(...ahead)) : v;
  }
  const step = a.step ?? 1;
  const i = Number(((v - a.min) / step).toFixed(6));
  return Number(clamp(a.min + (dir > 0 ? Math.floor(i) + 1 : Math.ceil(i) - 1) * step, a.min, a.max).toFixed(6));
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

/** One axis's reading: click it to type a value, kept in range (with stops, the nearest stop); Enter or leaving the box commits, Escape drops it. */
function Reading({ a, v, disabled, onCommit }: { a: OrbitAxis; v: number; disabled?: boolean; onCommit: (v: number) => void }) {
  const [draft, setDraftState] = useState<string | null>(null);
  // The box's text as typed, read by commit: Enter commits and the blur that follows finds nothing left to commit.
  const typed = useRef<string | null>(null);
  const setDraft = (s: string | null) => {
    typed.current = s;
    setDraftState(s);
  };
  const commit = () => {
    const t = typed.current;
    if (t === null) return;
    setDraft(null);
    const n = Number(t);
    if (disabled || t.trim() === '' || !Number.isFinite(n)) return;
    const c = clamp(n, a.min, a.max);
    onCommit(a.stops?.length ? a.stops[nearest(a.stops, c)]! : Number(c.toFixed(6)));
  };
  if (draft === null)
    return (
      <button type="button" className={styles.value} disabled={disabled} aria-label={`${a.label}：${text(a, v)}，点击输入`} onClick={() => setDraft(String(v))}>
        {text(a, v)}
      </button>
    );
  return (
    <input
      className={styles.edit}
      type="number"
      inputMode="decimal"
      aria-label={`${a.label}（${a.min}–${a.max}）`}
      min={a.min}
      max={a.max}
      step="any"
      value={draft}
      autoFocus
      onChange={(e) => setDraft(e.currentTarget.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit();
        if (e.key === 'Escape') setDraft(null);
      }}
    />
  );
}

const KEYS: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };

export function OrbitPad({ label, x, y, disabled, onChange }: OrbitPadProps) {
  const disc = useRef<HTMLDivElement>(null);
  // The pair being dragged, then the pair asked last until its answer settles.
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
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
    const box = disc.current!.getBoundingClientRect();
    const r = box.width / 2;
    const p = fromDisc((e.clientX - box.left - r) / r, -(e.clientY - box.top - r) / r);
    return { x: valueAt(x, p.x), y: valueAt(y, p.y) };
  };

  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (disabled || e.button !== 0) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setDrag(read(e));
  };
  const move = (e: PointerEvent) => drag && setDrag(read(e));
  const up = (e: PointerEvent) => {
    if (!drag) return;
    const p = read(e);
    setDrag(null);
    commit(p.x, p.y);
  };

  const key = (e: KeyboardEvent) => {
    const d = KEYS[e.key];
    if (!d || disabled) return;
    e.preventDefault();
    commit(d[0] ? stepFrom(x, cur.x, d[0]) : cur.x, d[1] ? stepFrom(y, cur.y, d[1]) : cur.y);
  };

  const dot = at(x, y, cur.x, cur.y);
  const home = at(x, y, x.defaultValue, y.defaultValue);
  const grid = x.stops?.length && y.stops?.length ? x.stops.flatMap((sx) => y.stops!.map((sy) => ({ k: `${sx}/${sy}`, ...at(x, y, sx, sy) }))) : [];
  const valueText = `${x.label} ${text(x, cur.x)}，${y.label} ${text(y, cur.y)}`;
  return (
    <span className={styles.pad} data-stub="OrbitPad" data-disabled={disabled || undefined}>
      <span className={styles.read}>
        <span aria-hidden="true">{x.label}</span>
        <Reading a={x} v={cur.x} disabled={disabled} onCommit={(nx) => commit(nx, cur.y)} />
        <span aria-hidden="true">{y.label}</span>
        <Reading a={y} v={cur.y} disabled={disabled} onCommit={(ny) => commit(cur.x, ny)} />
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
        title={disabled ? undefined : '拖动圆点调整，双击归位'}
        data-dragging={drag ? '' : undefined}
        style={{ '--dot-x': dot.left, '--dot-y': dot.top } as CSSProperties}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={() => setDrag(null)}
        onDoubleClick={() => !disabled && commit(x.defaultValue, y.defaultValue)}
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

export const OrbitPadDemos: Array<{ name: string; props: OrbitPadProps }> = [
  {
    name: 'stops',
    props: {
      label: '主光方向',
      x: { label: '水平', value: 15, min: -15, max: 15, stops: [-15, 0, 15], defaultValue: 0, format: (v) => `${v}°` },
      y: { label: '俯仰', value: 0, min: -10, max: 10, stops: [-10, 0, 10], defaultValue: 0, format: (v) => `${v}°` },
      onChange: () => {},
    },
  },
  {
    name: 'continuous',
    props: {
      label: '主光方向',
      x: { label: '水平', value: -20, min: -45, max: 45, defaultValue: 0, format: (v) => `${v}°` },
      y: { label: '俯仰', value: 12, min: -30, max: 30, defaultValue: 0, format: (v) => `${v}°` },
      onChange: () => {},
    },
  },
  {
    name: 'disabled',
    props: {
      label: '主光方向',
      x: { label: '水平', value: 0, min: -15, max: 15, defaultValue: 0 },
      y: { label: '俯仰', value: 0, min: -10, max: 10, defaultValue: 0 },
      disabled: true,
      onChange: () => {},
    },
  },
];
