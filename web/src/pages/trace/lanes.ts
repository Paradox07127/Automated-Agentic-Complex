// 事件线: the T1 events of one stretch of time as parallel lanes (inputs by source, stage, decisions, renderer
// feedback, speech), and the walk along `causation_id` up to an event's causes and down to its effects.
import { isoToMs } from '../../domain';
import i18next from '../../i18n';

/** Whether `v` is one of `ids`. */
export const isIn = <K extends string>(ids: readonly K[], v: string): v is K => (ids as readonly string[]).includes(v);

/** A `/trace/*` event with the fields the lanes read (trace_store.py `_emit`). */
export interface LaneEvent {
  event_id: string;
  trace_id: string;
  causation_id: string | null;
  kind: string;
  status: string;
  producer: string;
  t_wall: string;
  duration_ms?: number;
  attrs: Record<string, unknown>;
}

/** `signal.changed` sources, in lane order. */
export const SOURCES = ['coarse', 'content', 'pointer', 'attention', 'present', 'touch', 'override', 'pause', 'turn'] as const;
export type Source = (typeof SOURCES)[number];
export type LaneId = `in.${Source}` | 'stage' | 'decide' | 'body' | 'speech';
const LANE_ORDER: LaneId[] = [...SOURCES.map((s): LaneId => `in.${s}`), 'stage', 'decide', 'body', 'speech'];
export const laneName = (id: LaneId) => i18next.t(`trace:lanes.name.${id}`);

const DECIDE = new Set(['motion.chosen', 'behavior.refused', 'behavior.dispatched']);
const BODY = new Set(['motion.state', 'behavior.receipt']);

/** The lane an event is drawn in; null for a kind the lanes do not draw (it still counts in the causation walk). */
export function laneOf(e: Pick<LaneEvent, 'kind' | 'attrs'>): LaneId | null {
  if (e.kind === 'signal.changed') {
    const s = e.attrs.source;
    return typeof s === 'string' && isIn(SOURCES, s) ? `in.${s}` : null;
  }
  if (e.kind === 'stage.changed') return 'stage';
  if (DECIDE.has(e.kind)) return 'decide';
  if (BODY.has(e.kind)) return 'body';
  if (e.kind.startsWith('speech.') || e.kind.startsWith('playback.')) return 'speech';
  return null;
}

/** The lanes to draw, in order: every non-input lane, and the input lanes that have an event. */
export function lanesOf(events: readonly LaneEvent[]): LaneId[] {
  const seen = new Set(events.map(laneOf));
  return LANE_ORDER.filter((l) => !l.startsWith('in.') || seen.has(l));
}

/** The time range picker, minutes back from now. */
export const RANGES = [5, 15, 60] as const;
export type Range = (typeof RANGES)[number];

export const inWindow = (events: readonly LaneEvent[], t0: number, t1: number) =>
  events.filter((e) => {
    const t = isoToMs(e.t_wall);
    return t >= t0 && t <= t1;
  });

interface Walk {
  byId: ReadonlyMap<string, LaneEvent>;
  children: ReadonlyMap<string, LaneEvent[]>;
}

export function walkOf(events: readonly LaneEvent[]): Walk {
  const byId = new Map(events.map((e) => [e.event_id, e]));
  const children = new Map<string, LaneEvent[]>();
  for (const e of events) {
    if (e.causation_id == null) continue;
    const list = children.get(e.causation_id);
    if (list) list.push(e);
    else children.set(e.causation_id, [e]);
  }
  return { byId, children };
}

/** The chain of causes, nearest first; stops at a root or at an event outside the stretch. */
export function causesOf(w: Walk, id: string): LaneEvent[] {
  const out: LaneEvent[] = [];
  const seen = new Set([id]);
  let up = w.byId.get(id)?.causation_id ?? null;
  while (up != null && !seen.has(up)) {
    const e = w.byId.get(up);
    if (!e) break;
    out.push(e);
    seen.add(up);
    up = e.causation_id;
  }
  return out;
}

/** Everything the event caused, directly or through others, breadth first. */
export function effectsOf(w: Walk, id: string): LaneEvent[] {
  const out: LaneEvent[] = [];
  const seen = new Set([id]);
  const queue = [id];
  for (let i = 0; i < queue.length; i += 1) {
    for (const c of w.children.get(queue[i]!) ?? []) {
      if (seen.has(c.event_id)) continue;
      seen.add(c.event_id);
      out.push(c);
      queue.push(c.event_id);
    }
  }
  return out;
}

const STAGE = ['offstage', 'quiet', 'normal', 'engaged'] as const;
const PHASE = ['started', 'cycle_end', 'ended', 'expired', 'rejected', 'prepared', 'running', 'completed', 'blocked', 'cancelled'] as const;
const SPEECH = ['speech.requested', 'speech.first_audio', 'speech.finished', 'playback.started', 'playback.ended', 'playback.interrupted', 'playback.buffering',
  'playback.resumed', 'playback.degraded'] as const;

const str = (v: unknown) => (v == null ? '—' : typeof v === 'object' ? String((v as { head?: unknown }).head ?? '…') : String(v));
const stage = (v: unknown) => {
  const s = str(v);
  return isIn(STAGE, s) ? i18next.t(`trace:lanes.stage.${s}`) : s;
};
const phase = (v: unknown) => {
  const s = str(v);
  return isIn(PHASE, s) ? i18next.t(`trace:lanes.phase.${s}`) : s;
};

/** One line naming what the event says. */
export function labelOf(e: LaneEvent): string {
  const a = e.attrs;
  switch (e.kind) {
    case 'signal.changed':
      return `${str(a.key)} → ${str(a.value)}`;
    case 'stage.changed':
      return `${stage(a.from)} → ${stage(a.to)}`;
    case 'motion.chosen':
      return i18next.t('trace:lanes.label.chosen', { clip: str(a.clip) });
    case 'behavior.refused':
      return i18next.t('trace:lanes.label.refused', { what: str(a.trigger_event ?? a.behavior_type), reason: str(a.reason) });
    case 'behavior.dispatched':
      return i18next.t('trace:lanes.label.dispatched', { type: str(a.behavior_type) });
    case 'motion.state':
      return `${str(a.clip)} ${phase(a.phase)}`;
    case 'behavior.receipt':
      return `${str(a.behavior_type)} ${phase(a.phase)}${a.reason ? ` │ ${str(a.reason)}` : ''}`;
    default:
      return isIn(SPEECH, e.kind) ? i18next.t(`trace:lanes.speech.${e.kind}`) : e.kind;
  }
}

/** How a mark is drawn: a refusal or a failure, the user's own play, or the usual. */
export type Tone = 'bad' | 'user' | 'ok';
export function toneOf(e: LaneEvent): Tone {
  const a = e.attrs;
  if (a.origin === 'user' || a.reason === 'user_play') return 'user';
  if (e.kind === 'behavior.refused' || e.status !== 'ok' || a.phase === 'rejected' || a.reason === 'connection_lost') return 'bad';
  return 'ok';
}

/** Sub-rows within one lane so marks closer than `gap` (fraction of the width) do not cover each other; with every
 *  sub-row taken, a mark goes where the last mark is farthest away. `xs` is sorted. */
export function pack(xs: readonly number[], gap: number, rows: number): number[] {
  const last: number[] = [];
  return xs.map((x) => {
    let r = last.findIndex((l) => x - l >= gap);
    if (r < 0) r = last.length < rows ? last.length : last.indexOf(Math.min(...last));
    last[r] = x;
    return r;
  });
}
