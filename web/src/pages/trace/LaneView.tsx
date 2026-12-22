import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import type { ChartStatus } from '../../charts';
import { isoToMs } from '../../domain';
import i18next from '../../i18n';
import { Btn, Empty, isTyping, Menu, type MenuItem, overlayOpen, Pill, Row, SecHead, Skel } from '../../ui';
import { GameFrame, GameSeg, StatusLamp } from '../../ui/game';
import { errText } from '../../features/error/errText';
import { clockOf, LAMP, type Shape } from './data';
import { causesOf, effectsOf, inWindow, isIn, labelOf, laneName as nameOfLane, laneOf, lanesOf, type LaneEvent, type LaneId, pack, type Range, RANGES, toneOf, walkOf } from './lanes';
import { isOffline } from './TurnList';
import l from './Lanes.module.css';
import t from './Trace.module.css';

const ROW = 18;
const PAD = 6;
const ROWS_MAX = 3;
/** Marks closer than this fraction of the width go to the next sub-row. */
const GAP = 0.012;
const TICK_MIN: Readonly<Record<Range, number>> = { 5: 1, 15: 3, 60: 10 };
type EventStatus = 'ok' | 'blocked' | 'failed' | 'cancelled' | 'expired' | 'unknown';
const STATUS: Readonly<Record<EventStatus, Shape>> = { ok: 'ok', blocked: 'skip', failed: 'fail', cancelled: 'cut', expired: 'cut', unknown: 'unk' };
const STATUS_IDS = Object.keys(STATUS) as EventStatus[];

const valueOf = (v: unknown): string => {
  if (v == null) return '—';
  if (Array.isArray(v)) return v.map(valueOf).join(', ') || '—';
  if (typeof v === 'object') {
    const x = v as { len?: unknown; head?: unknown };
    if (typeof x.len === 'number') return `${String(x.head ?? '')}${typeof x.head === 'string' && x.head.length < x.len ? '…' : ''} │ ${i18next.t('trace:steps.chars', { count: x.len })}`;
    return JSON.stringify(v);
  }
  return String(v);
};

interface Mark {
  e: LaneEvent;
  x: number;
  row: number;
  /** Half the distance to the nearest mark of the lane before and after it, any sub-row, as a fraction of the width. */
  room: [number, number];
  /** Distance to the nearest mark in the sub-row above and below it, as a fraction of the width; 1 when there is none. */
  near: [number, number];
}

/** Distance from mark `i` to the nearest mark in sub-row `row`; `xs` is sorted. */
function nearestIn(xs: readonly number[], rows: readonly number[], i: number, row: number): number {
  let d = 1;
  for (let j = i - 1; j >= 0 && xs[i]! - xs[j]! < d; j--) if (rows[j] === row) d = xs[i]! - xs[j]!;
  for (let j = i + 1; j < xs.length && xs[j]! - xs[i]! < d; j++) if (rows[j] === row) d = xs[j]! - xs[i]!;
  return d;
}

export interface LaneViewProps {
  events: LaneEvent[];
  st: ChartStatus;
  /** Why the events could not be read. */
  error?: unknown;
  now: number;
  onRetry: () => void;
}

export function LaneView({ events, st, error, now, onRetry }: LaneViewProps) {
  const { t: tr } = useTranslation(['trace', 'common']);
  const [range, setRange] = useState<Range>(5);
  const [hidden, setHidden] = useState<ReadonlySet<LaneId>>(new Set());
  const [sel, setSel] = useState<string | null>(null);
  const board = useRef<HTMLDivElement>(null);
  const t1 = now;
  const t0 = now - range * 60_000;
  const all = useMemo(() => inWindow(events, t0, t1).sort((a, b) => isoToMs(a.t_wall) - isoToMs(b.t_wall)), [events, t0, t1]);
  const walk = useMemo(() => walkOf(all), [all]);
  const lanes = useMemo(() => lanesOf(all), [all]);
  const shown = lanes.filter((id) => !hidden.has(id));
  const marks = useMemo(() => {
    const by = new Map<LaneId, Mark[]>();
    for (const id of lanes) {
      const list = all.filter((e) => laneOf(e) === id);
      const xs = list.map((e) => Math.min(1, Math.max(0, (isoToMs(e.t_wall) - t0) / (t1 - t0))));
      const rows = pack(xs, GAP, ROWS_MAX);
      by.set(id, list.map((e, i) => ({
        e,
        x: xs[i]!,
        row: rows[i]!,
        room: [i > 0 ? (xs[i]! - xs[i - 1]!) / 2 : 1, i < xs.length - 1 ? (xs[i + 1]! - xs[i]!) / 2 : 1],
        near: [nearestIn(xs, rows, i, rows[i]! - 1), nearestIn(xs, rows, i, rows[i]! + 1)],
      })));
    }
    return by;
  }, [all, lanes, t0, t1]);
  const picked = sel ? (walk.byId.get(sel) ?? null) : null;
  const causes = useMemo(() => (picked ? causesOf(walk, picked.event_id) : []), [walk, picked]);
  const effects = useMemo(() => (picked ? effectsOf(walk, picked.event_id) : []), [walk, picked]);
  const rel = new Map<string, 'cause' | 'effect' | 'sel'>([...causes.map((e) => [e.event_id, 'cause'] as const), ...effects.map((e) => [e.event_id, 'effect'] as const)]);
  if (picked) rel.set(picked.event_id, 'sel');

  // Where each drawn mark sits, for the lines between the picked event and its causes and effects.
  const tops = new Map<LaneId, number>();
  let y = 0;
  const heights = shown.map((id) => {
    const h = PAD * 2 + ROW * (Math.max(0, ...(marks.get(id) ?? []).map((m) => m.row)) + 1);
    tops.set(id, y);
    y += h;
    return h;
  });
  const at = new Map<string, [number, number]>();
  for (const id of shown) for (const m of marks.get(id) ?? []) at.set(m.e.event_id, [m.x, tops.get(id)! + PAD + m.row * ROW + ROW / 2]);
  const edges = picked ? [...rel.keys()].flatMap((id) => {
    const c = walk.byId.get(id)?.causation_id;
    const a = c != null && rel.has(c) ? at.get(c) : undefined;
    const b = at.get(id);
    return a && b ? [[a, b] as const] : [];
  }) : [];

  useEffect(() => {
    if (!sel) return;
    const esc = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || isTyping(document.activeElement) || overlayOpen()) return;
      e.preventDefault();
      setSel(null);
    };
    window.addEventListener('keydown', esc, true);
    return () => window.removeEventListener('keydown', esc, true);
  }, [sel]);

  const drawn = all.filter((e) => {
    const id = laneOf(e);
    return id != null && !hidden.has(id);
  });
  const pick = (id: string) => {
    setSel(id);
    board.current?.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`)?.focus();
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const i = drawn.findIndex((x) => x.event_id === sel);
    const next = drawn[i < 0 ? (e.key === 'ArrowRight' ? 0 : drawn.length - 1) : Math.max(0, Math.min(drawn.length - 1, i + (e.key === 'ArrowRight' ? 1 : -1)))];
    if (!next) return;
    e.preventDefault();
    pick(next.event_id);
  };
  const toggle = (id: string) => setHidden((h) => {
    const n = new Set(h);
    if (n.has(id as LaneId)) n.delete(id as LaneId);
    else n.add(id as LaneId);
    return n;
  });

  const step = TICK_MIN[range] * 60_000;
  const ticks = Array.from({ length: Math.floor(range / TICK_MIN[range]) + 1 }, (_, i) => t1 - i * step).reverse();
  const laneName = (e: LaneEvent) => {
    const id = laneOf(e);
    return id ? nameOfLane(id) : e.kind;
  };
  const item = (e: LaneEvent) => (
    <li key={e.event_id}>
      <Row
        height="compact"
        title={<span className={l.ref} data-tone={toneOf(e)} title={labelOf(e)}>{labelOf(e)}</span>}
        sub={<><span className={t.num}>{clockOf(isoToMs(e.t_wall), true)}</span> │ {laneOf(e) ? laneName(e) : '—'}</>}
        onClick={() => pick(e.event_id)}
      />
    </li>
  );
  const msg = st === 'error' ? tr('lanes.view.readFailed') : st === 'loading' ? null : all.length === 0 ? tr('lanes.view.none', { count: range }) : null;
  const status: [Shape, string] | null = picked ? (isIn(STATUS_IDS, picked.status) ? [STATUS[picked.status], tr(`lanes.status.${picked.status}`)] : ['unk', picked.status]) : null;

  return (
    <div className={l.view}>
      <section className={l.board} aria-label={tr('lanes.view.board')}>
        <div className={l.head}>
          <GameSeg label={tr('lanes.view.range')} value={String(range)} options={RANGES.map((m) => ({ value: String(m), label: tr('lanes.view.lastMinutes', { count: m }) }))} onChange={(v) => setRange(Number(v) as Range)} />
          <span className={l.count}>
            <Trans t={tr} i18nKey="lanes.view.count" count={drawn.length} components={{ num: <b className={t.num} /> }} />
          </span>
          <span className={l.sp} />
          {hidden.size > 0 && <span className={l.count}>{tr('lanes.view.hidden', { count: hidden.size })}</span>}
          <Menu label={tr('lanes.view.filter')} icon="tune" align="right" narrowed={hidden.size > 0} items={[{ kind: 'head', label: tr('lanes.view.visible') }, ...lanes.map((id): MenuItem => ({ kind: 'item', label: nameOfLane(id), checked: !hidden.has(id), onSelect: () => toggle(id) }))]} />
        </div>
        {st === 'loading' ? (
          <Skel rows={3} />
        ) : msg != null ? (
          <Empty
            size="compact"
            title={msg}
            desc={st === 'error' ? (isOffline(error) ? tr('list.agentdDown') : errText(error)) : undefined}
            action={st === 'error' ? <Btn variant="secondary" size="sm" icon="refresh" onClick={onRetry}>{tr('common:actions.retry')}</Btn> : undefined}
          />
        ) : (
          <div className={l.scroll}>
            <div className={l.axis} aria-hidden="true">
              {ticks.map((tk) => (
                <span key={tk} style={{ left: `${((tk - t0) / (t1 - t0)) * 100}%` }}>{clockOf(tk)}</span>
              ))}
            </div>
            <div ref={board} className={l.lanes} data-picked={picked ? '' : undefined} onKeyDown={onKey}>
              <div className={l.rules} aria-hidden="true">
                {ticks.map((tk) => <i key={tk} style={{ left: `${((tk - t0) / (t1 - t0)) * 100}%` }} />)}
                <svg width="100%" height={y}>
                  {edges.map(([a, b], i) => <line key={i} x1={`${a[0] * 100}%`} y1={a[1]} x2={`${b[0] * 100}%`} y2={b[1]} />)}
                </svg>
              </div>
              {shown.map((id, i) => (
                <div key={id} className={l.lane} role="group" aria-label={nameOfLane(id)} data-g={id.startsWith('in.') ? 'in' : id} style={{ height: heights[i] }}>
                  <span className={l.name}>{nameOfLane(id)}</span>
                  <div className={l.track}>
                    {(marks.get(id) ?? []).map((m) => (
                      <button
                        key={m.e.event_id}
                        type="button"
                        className={l.mark}
                        data-id={m.e.event_id}
                        data-tone={toneOf(m.e)}
                        data-rel={rel.get(m.e.event_id)}
                        aria-pressed={sel === m.e.event_id}
                        aria-label={`${clockOf(isoToMs(m.e.t_wall))} ${labelOf(m.e)}`}
                        title={labelOf(m.e)}
                        style={{ left: `${m.x * 100}%`, top: PAD + m.row * ROW, '--before': m.room[0], '--after': m.room[1], '--above': m.near[0], '--below': m.near[1] } as CSSProperties}
                        onClick={() => setSel(sel === m.e.event_id ? null : m.e.event_id)}
                      />
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>
      <GameFrame label={tr('lanes.view.picked')}>
        {!picked ? (
          <Empty size="compact" title={tr('lanes.view.pickHint')} />
        ) : (
          <div className={l.dscroll} key={picked.event_id}>
            <div className={l.dh}>
              <Pill size="lg">{laneName(picked)}</Pill>
              <span className={`${t.num} ${l.when}`}>{clockOf(isoToMs(picked.t_wall), true)}</span>
              {status && <StatusLamp state={LAMP[status[0]]} label={status[1]} />}
            </div>
            <b className={l.title} data-tone={toneOf(picked)}>{labelOf(picked)}</b>
            <span className={l.meta}>
              <span className={t.mono}>{picked.kind}</span> │ {picked.producer} │ trace {picked.trace_id.slice(0, 8)}
            </span>
            <dl className={l.attrs} aria-label={tr('lanes.view.fields')}>
              {Object.entries(picked.attrs).map(([k, v]) => (
                <div key={k}>
                  <dt className={t.mono}>{k}</dt>
                  <dd title={valueOf(v)}>{valueOf(v)}</dd>
                </div>
              ))}
            </dl>
            <SecHead title={tr('lanes.view.causes')} count={causes.length} right={<i className={l.sw} data-rel="cause" aria-hidden="true" />} />
            {causes.length ? <ol className={l.refs} aria-label={tr('lanes.view.causes')}>{causes.map(item)}</ol> : <span className={l.none}>{tr('lanes.view.noLinks')}</span>}
            <SecHead title={tr('lanes.view.effects')} count={effects.length} right={<i className={l.sw} data-rel="effect" aria-hidden="true" />} />
            {effects.length ? <ol className={l.refs} aria-label={tr('lanes.view.effects')}>{effects.map(item)}</ol> : <span className={l.none}>{tr('lanes.view.noLinks')}</span>}
          </div>
        )}
      </GameFrame>
    </div>
  );
}
