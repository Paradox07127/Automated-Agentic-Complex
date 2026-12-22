// 通讯条 state machine: IDLE (no bar) → STREAMING → LINGER → FADING → IDLE; INTERRUPTED and ERROR stay
// their own time; HELD (hover or expanded) stops the clock. Pure, so the timing is unit-tested.
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';
import { codeText } from '../../../domain/errorText';
import i18next from '../../../i18n';
import { NEXT } from '../../../domain/replyFailure';
import type { NavTarget } from '../../../shell/nav';

/** `reason` of a proactive, ritual or tap `line` (proactive.py `line_reason`, rituals_glue.py `tap`). */
interface LineReason {
  code: string;
  minutes?: number;
  away_min?: number;
  dwell_min?: number;
  /** A proactive line's gate category; a ritual's ritual. */
  kind?: string;
  /** agentd's 「为什么现在说」 for a proactive line. */
  text?: string;
}

/** One `/feed` `line` event, as server.py `_line` publishes it. */
export interface LineEvent {
  id: string;
  delta: string;
  final: boolean;
  cancelled: boolean;
  error: string | null;
  /** `agent`: the role's foreground run answers (run_id set); `side`: a line outside that run while it works;
   * `character` otherwise. */
  lane: 'agent' | 'side' | 'character';
  reason: LineReason | null;
  /** agentd voices the line (turns.py `speak`: a voice, the character's voice profile, not muted). */
  speak: boolean;
  /** The utterance her voice plays it in, from the event after the first clause was voiced. */
  utterance: string | null;
  /** The conversation the line belongs to; absent outside one. */
  conversation?: string;
}

/** thinking: agentd accepted the user's turn and no word of the answer has come yet. */
export type Phase = 'thinking' | 'streaming' | 'linger' | 'interrupted' | 'error' | 'fading';

export interface Bar {
  id: string;
  /** side: a read-only side session's answer while the foreground run works. */
  kind: 'main' | 'side';
  text: string;
  phase: Phase;
  reason: LineReason | null;
  /** An error bar's code: the line's `error`, or `LOST` / `NO_REPLY` when the panel ended the line itself. */
  error: string | null;
  held: boolean;
  /** ms left in the current timed phase; total is that phase's whole time. */
  left: number;
  total: number;
  /** The line's `speak` and the first `utterance_id` it carried; absent on a thinking bar. */
  speak?: boolean;
  utterance?: string | null;
  /** `<id>.<action>` of the user plug-in action the line answers. */
  plugin?: string;
  /** The conversation the line belongs to; absent outside one. */
  conversation?: string;
}

export interface CommState {
  bars: Bar[];
  /** line_id of the foreground run's line until its final. */
  run: string | null;
  /** Lines closed before their final: their later deltas are dropped, and the id is forgotten at the final. */
  closed: readonly string[];
  /** Her main lines with words a newer main bar took the place of, oldest first: several can go within one render. */
  before: readonly Bar[];
  /** Conversations the user deleted, last last: the talk and the 通讯窗 log drop their lines too. */
  deleted: readonly string[];
}

export type CommAction =
  | { type: 'line'; line: LineEvent }
  | { type: 'accepted'; id: string; side: boolean; plugin?: string; conversation?: string }
  /** The line's run stopped to ask the user a question: its question card answers, and its final comes empty. */
  | { type: 'asking'; id: string }
  | { type: 'tick'; dt: number }
  | { type: 'hold'; id: string; held: boolean }
  | { type: 'close'; id: string }
  /** The feed sent `reset` or `gap`: the open lines' ends may never come. */
  | { type: 'lost' }
  /** The user deleted the conversation: its lines go, and an open one's later deltas are dropped. */
  | { type: 'deleted'; conversation: string };

const INTERRUPTED_MS = 4000;
export const ERROR_MS = 8000;
export const FADE_MS = 200;
/** A thinking bar whose line never came turns into a `NO_REPLY` error after this long. */
export const THINKING_MAX_MS = 120_000;
/** A streaming bar that gets no event of its line for this long turns into a `STALLED` error and its line is closed. Longer
 * than agentd's own ends of a stalled reply (120 s without output, 210 s for a tool call), so only a line it lost ends here. */
export const STREAM_IDLE_MS = 240_000;

/** Error codes of lines the panel ended itself. */
export const LOST = 'feed_lost';
export const NO_REPLY = 'no_reply';
export const STALLED = 'stream_stalled';
export const EMPTY = 'empty_reply';
const ENDED = {
  [LOST]: 'surfaces:comm.lost',
  [NO_REPLY]: 'surfaces:comm.noReply',
  [STALLED]: 'surfaces:comm.stalled',
  [EMPTY]: 'domain:reply.empty',
} as const;

export const INITIAL: CommState = { bars: [], run: null, closed: [], before: [], deleted: [] };

/** How many replaced lines `before` keeps. */
const BEFORE_KEEP = 12;
/** How many lines `closed` keeps: a feed lost or reset never brings their final. */
const CLOSED_KEEP = 64;

/** What an error bar says, and the one next step its code offers. */
export function failOf(bar: Bar): { reason: string; next: { label: string; to: NavTarget } | null } {
  const code = bar.error ?? '';
  const ended = code === LOST || code === NO_REPLY || code === STALLED || code === EMPTY ? i18next.t(ENDED[code]) : null;
  return { reason: ended ?? codeText(code) ?? i18next.t('surfaces:comm.failed'), next: NEXT[code] ?? null };
}

/** How long a finished line stays: clamp(3.5 s + 70 ms × characters, 4 s, 15 s). */
export function lingerMs(text: string): number {
  return Math.min(15000, Math.max(4000, 3500 + 70 * [...text].length));
}

/** The `data` of a `line` event; null when it is not one. */
export function parseLine(data: string): LineEvent | null {
  let d: Record<string, unknown> | null;
  try {
    d = asObject(JSON.parse(data));
  } catch {
    return null;
  }
  if (!d || typeof d.line_id !== 'string' || !d.line_id) return null;
  const r = asObject(d.reason);
  return {
    id: d.line_id,
    delta: typeof d.text_delta === 'string' ? d.text_delta : '',
    final: d.final === true,
    cancelled: d.cancelled === true,
    error: typeof d.error === 'string' && d.error ? d.error : null,
    lane: d.lane === 'agent' ? 'agent' : d.lane === 'side' ? 'side' : 'character',
    reason: r && typeof r.code === 'string' ? (r as unknown as LineReason) : null,
    speak: d.speak === true,
    utterance: typeof d.utterance_id === 'string' && d.utterance_id ? d.utterance_id : null,
    ...(typeof d.conversation_id === 'string' && d.conversation_id ? { conversation: d.conversation_id } : {}),
  };
}

/** The line id, side flag, plug-in action and conversation of a `turn_accepted` event; null when it is not one. */
export function parseAccepted(data: string): { id: string; side: boolean; plugin?: string; conversation?: string } | null {
  let d: Record<string, unknown> | null;
  try {
    d = asObject(JSON.parse(data));
  } catch {
    return null;
  }
  if (!d || typeof d.line_id !== 'string' || !d.line_id || typeof d.side !== 'boolean') return null;
  return { id: d.line_id, side: d.side, ...(typeof d.plugin === 'string' && d.plugin ? { plugin: d.plugin } : {}),
    ...(typeof d.conversation_id === 'string' && d.conversation_id ? { conversation: d.conversation_id } : {}) };
}

/** The id of a conversation a `conversation` event says was deleted; else null. */
export function parseDeleted(data: string): string | null {
  let d: Record<string, unknown> | null;
  try {
    d = asObject(JSON.parse(data));
  } catch {
    return null;
  }
  return d && d.action === 'deleted' && typeof d.conversation_id === 'string' && d.conversation_id ? d.conversation_id : null;
}

/** The line id of an `agent_run` whose foreground run waits for the user (run_id is the line's id); else null. */
export function parseAsking(data: string): string | null {
  let d: Record<string, unknown> | null;
  try {
    d = asObject(JSON.parse(data));
  } catch {
    return null;
  }
  return d && d.phase === 'waiting_user' && d.work_kind === 'foreground' && typeof d.run_id === 'string' && d.run_id ? d.run_id : null;
}

/** The phase a final event moves a streaming bar to; null when nothing is left to show. */
function settle(bar: Bar, e: LineEvent): Bar | null {
  if (!e.final) return bar;
  if (e.error) return { ...bar, phase: 'error', error: e.error, left: ERROR_MS, total: ERROR_MS };
  if (!bar.text.trim()) return null;
  if (e.cancelled) return { ...bar, phase: 'interrupted', left: INTERRUPTED_MS, total: INTERRUPTED_MS };
  const t = lingerMs(bar.text);
  return { ...bar, phase: 'linger', left: t, total: t };
}

const order = (bars: Bar[]) => [...bars.filter((b) => b.kind === 'main'), ...bars.filter((b) => b.kind === 'side')];

function add(s: CommState, old: Bar[], fresh: Bar): Pick<CommState, 'bars' | 'before'> {
  // A new main line replaces the main bar; a side session supersedes the one before it.
  const gone = fresh.kind === 'main' ? old.filter((b) => b.kind === 'main' && b.text.trim()) : [];
  return { bars: order([...old.filter((b) => b.kind !== fresh.kind), fresh]), before: gone.length ? [...s.before, ...gone].slice(-BEFORE_KEEP) : s.before };
}

function onLine(s: CommState, e: LineEvent): CommState {
  const run = e.lane === 'agent' ? (e.final ? (s.run === e.id ? null : s.run) : e.id) : s.run;
  if (s.closed.includes(e.id)) return { ...s, run, closed: e.final ? s.closed.filter((id) => id !== e.id) : s.closed };
  const at = s.bars.findIndex((b) => b.id === e.id);
  const old = s.bars[at];
  if (old) {
    const waiting = old.phase === 'thinking' || old.error === NO_REPLY;
    if (waiting ? !e.delta && !e.final : old.phase !== 'streaming') return { ...s, run };
    // An accepted turn that ends without a word or an error: the model sent nothing, and the bar must not just vanish.
    const empty = waiting && e.final && !e.error && !e.cancelled && !(old.text + e.delta).trim();
    const next = empty ? { ...old, phase: 'error' as const, error: EMPTY, left: ERROR_MS, total: ERROR_MS } : settle({ ...old, phase: 'streaming', error: null, text: old.text + e.delta, speak: e.speak, utterance: old.utterance ?? e.utterance, left: STREAM_IDLE_MS, total: STREAM_IDLE_MS }, e);
    return { ...s, run, bars: next ? s.bars.map((b, i) => (i === at ? next : b)) : s.bars.filter((_, i) => i !== at) };
  }
  if (!e.delta && !(e.final && e.error)) return { ...s, run };
  const kind = e.lane === 'side' || (e.lane === 'character' && s.run !== null) ? 'side' : 'main';
  const fresh = settle({ id: e.id, kind, text: e.delta, phase: 'streaming', reason: e.reason, error: null, held: false, left: STREAM_IDLE_MS, total: STREAM_IDLE_MS,
    speak: e.speak, utterance: e.utterance, ...(e.conversation ? { conversation: e.conversation } : {}) }, e);
  if (!fresh) return { ...s, run };
  return { ...s, ...add(s, s.bars, fresh), run };
}

function onAccepted(s: CommState, id: string, side: boolean, plugin?: string, conversation?: string): CommState {
  if (s.bars.some((b) => b.id === id)) return s;
  const kind = side ? 'side' : 'main';
  const fresh: Bar = { id, kind, text: '', phase: 'thinking', reason: null, error: null, held: false, left: THINKING_MAX_MS, total: THINKING_MAX_MS,
    ...(plugin ? { plugin } : {}), ...(conversation ? { conversation } : {}) };
  return { ...s, ...add(s, s.bars.filter((b) => b.phase !== 'thinking' || b.kind !== kind), fresh) };
}

/** She is still thinking or saying it. */
export const isLive = (b: Bar) => b.phase === 'thinking' || b.phase === 'streaming';

function onLost(s: CommState): CommState {
  if (s.run === null && !s.bars.some(isLive)) return s;
  const bars = s.bars.map((b): Bar => (isLive(b) ? { ...b, phase: 'error', error: LOST, left: ERROR_MS, total: ERROR_MS } : b));
  return { ...s, bars, run: null };
}

function onDeleted(s: CommState, conversation: string): CommState {
  const gone = s.bars.filter((b) => b.conversation === conversation);
  const open = gone.filter(isLive).map((b) => b.id);
  return { ...s, bars: s.bars.filter((b) => b.conversation !== conversation), before: s.before.filter((b) => b.conversation !== conversation),
    closed: open.length ? [...s.closed, ...open].slice(-CLOSED_KEEP) : s.closed, deleted: [...s.deleted, conversation].slice(-CLOSED_KEEP) };
}

function onTick(s: CommState, dt: number): CommState {
  let changed = false;
  const bars: Bar[] = [];
  const lost: string[] = [];
  for (const b of s.bars) {
    if (b.phase !== 'fading' && b.held) {
      bars.push(b);
      continue;
    }
    changed = true;
    const left = b.left - dt;
    if (left > 0) bars.push({ ...b, left });
    else if (b.phase === 'thinking') bars.push({ ...b, phase: 'error', error: NO_REPLY, left: ERROR_MS, total: ERROR_MS });
    else if (b.phase === 'streaming') {
      bars.push({ ...b, phase: 'error', error: STALLED, left: ERROR_MS, total: ERROR_MS });
      lost.push(b.id);
    } else if (b.phase !== 'fading') bars.push({ ...b, phase: 'fading', left: FADE_MS });
  }
  if (!changed) return s;
  return lost.length ? { ...s, bars, closed: [...s.closed, ...lost].slice(-CLOSED_KEEP) } : { ...s, bars };
}

export function commReducer(s: CommState, a: CommAction): CommState {
  switch (a.type) {
    case 'line':
      return onLine(s, a.line);
    case 'accepted':
      return onAccepted(s, a.id, a.side, a.plugin, a.conversation);
    case 'asking':
      return s.bars.some((b) => b.id === a.id && !b.text.trim()) ? { ...s, bars: s.bars.filter((b) => b.id !== a.id) } : s;
    case 'tick':
      return onTick(s, a.dt);
    case 'hold':
      if (!s.bars.some((b) => b.id === a.id && b.held !== a.held)) return s;
      return { ...s, bars: s.bars.map((b) => (b.id === a.id ? { ...b, held: a.held } : b)) };
    case 'close': {
      const bar = s.bars.find((b) => b.id === a.id);
      if (!bar) return s;
      return { ...s, bars: s.bars.filter((b) => b.id !== a.id), closed: isLive(bar) ? [...s.closed, a.id].slice(-CLOSED_KEEP) : s.closed };
    }
    case 'lost':
      return onLost(s);
    case 'deleted':
      return onDeleted(s, a.conversation);
  }
}

/** /feedback counts proactive lines only; a ritual or tap line is a reply to a tap (turns.py `start_line`). */
export const asksFeedback = (r: LineReason | null) => r != null && r.code !== 'ritual' && r.code !== 'tap';
