// Her line's state machine: (THINKING →) STREAMING → LINGER → FADING; INTERRUPTED and ERROR stay their own time; `held` stops the clock.
import { codeText } from '../../../domain/errorText';
import i18next from '../../../i18n';
import { canRetry, nextOf } from '../../../domain/replyFailure';
import type { NavTarget } from '../../../shell/nav';

/** `reason` of a proactive, tap or thought `line` (rituals_glue.py `greet_day`, `tap`, `_proactive_publish`). */
interface LineReason {
  code: string;
}

/** One `/feed` `line` event, as agentd's daemon/line.py `_tell` publishes it; the end of a cleared line (lifecycle.py
 *  `LINE_END`) lacks `error`, `reason` and `speak`. */
interface LineEvent {
  line_id: string;
  text_delta: string;
  final: boolean;
  cancelled: boolean;
  error?: string | null;
  /** False on the final of a line whose turn could not be stored. */
  saved?: boolean;
  /** `agent`: the role's foreground run answers (run_id set); `side`: a line outside that run while it works;
   * `character` otherwise. */
  lane: 'agent' | 'side' | 'character';
  reason?: LineReason | null;
  /** agentd voices the line (line.py `_aloud`: a voice, the character's voice profile, not muted). */
  speak?: boolean;
  /** Only written into its conversation: the moment is not for it (do not disturb, a meeting, she is hidden, a dance as the user sent it). */
  quiet?: boolean;
  /** The utterance her voice plays it in, from the event after the first clause was voiced. */
  utterance_id?: string | null;
  conversation_id?: string | null;
  /** A thought's: her question, and the user's acceptance of it. */
  offer?: string | null;
  reply?: string | null;
  /** The name of the sticker she sent with it. */
  sticker?: string | null;
}

/** thinking: agentd accepted the user's turn and no word of the answer has come yet. */
type Phase = 'thinking' | 'streaming' | 'linger' | 'interrupted' | 'error' | 'fading';

export interface Bar {
  id: string;
  /** side: a read-only side session's answer while the foreground run works. */
  kind: 'main' | 'side';
  text: string;
  phase: Phase;
  reason: LineReason | null;
  /** An error bar's code: the line's `error`, or `LOST` when the feed broke off. */
  error: string | null;
  held: boolean;
  /** agentd could not store its turn. */
  unsaved?: boolean;
  /** Its run lost the network and is trying again. */
  offline?: boolean;
  /** ms left in the current phase; Infinity while agentd works on the line, which it always ends itself. */
  left: number;
  /** The line's `speak` and the last `utterance_id` it carried; absent on a thinking bar. */
  speak?: boolean;
  utterance?: string | null;
  /** `<id>.<action>` of the user plug-in action the line answers. */
  plugin?: string | undefined;
  /** The conversation the line belongs to; null or absent outside one. */
  conversation?: string | null | undefined;
  /** A thought's button and the line it sends. */
  offer?: string | null | undefined;
  reply?: string | null | undefined;
  /** The name of the sticker she sent with it. */
  sticker?: string | null | undefined;
}

export type Deletion = { conversation: string };

interface CommState {
  bars: Bar[];
  /** Her newest thought that came while a line of hers was up: it takes the bar once that has gone. */
  waiting: Bar | null;
  /** line_id of the foreground run's line until its final. */
  run: string | null;
  /** Lines closed before their final: their later deltas are dropped, and the id is forgotten at the final. */
  closed: readonly string[];
  /** Her main lines with words a newer main bar took the place of, oldest first: several can go within one render. */
  before: readonly Bar[];
  /** Deletions in feed order: the talk drops their lines too. */
  deleted: readonly Deletion[];
}

export type CommAction =
  | { type: 'line'; line: LineEvent }
  | { type: 'accepted'; id: string; side: boolean; plugin?: string | undefined; conversation: string | null }
  /** The line's run stopped to ask the user a question: its question card answers, and its final comes empty. */
  | { type: 'asking'; id: string }
  | { type: 'network'; id: string; offline: boolean }
  | { type: 'tick'; dt: number }
  | { type: 'hold'; id: string; held: boolean }
  | { type: 'close'; id: string }
  /** The feed sent `reset` or `gap`: the open lines' ends may never come. */
  | { type: 'lost' }
  /** The user deleted the conversation: its lines go, and an open one's later deltas are dropped. */
  | ({ type: 'deleted' } & Deletion);

const INTERRUPTED_MS = 4000;
export const ERROR_MS = 8000;
const FADE_MS = 200;

/** Error codes of lines the panel ended itself. */
const LOST = 'feed_lost';
const EMPTY = 'empty_reply';
const ENDED: Record<string, 'surfaces:comm.lost' | 'domain:reply.empty'> = {
  [LOST]: 'surfaces:comm.lost',
  [EMPTY]: 'domain:reply.empty',
};

export const INITIAL: CommState = { bars: [], waiting: null, run: null, closed: [], before: [], deleted: [] };

/** How many replaced lines `before` keeps. */
const BEFORE_KEEP = 12;

/** agentd ended her line with an error; it may still be at work on one the panel gave up on. */
export const failedThere = (b: Bar) => b.phase === 'error' && !(b.error! in ENDED);

/** What an error bar says, and the one next step its code offers where sending again does not help. */
export function failOf(bar: Bar): { reason: string; next: { label: string; to: NavTarget } | null } {
  const code = bar.error ?? '';
  const ended = ENDED[code];
  return { reason: (ended ? i18next.t(ended) : codeText(code)) ?? i18next.t('surfaces:comm.failed'), next: canRetry(code, 0, 0) ? null : nextOf(code) ?? null };
}

export const isThought = (b: Bar) => b.reason?.code === 'thought';

/** How long a finished line stays: clamp(3.5 s + 70 ms × characters, 4 s, 15 s). */
export function lingerMs(text: string): number {
  return Math.min(15000, Math.max(4000, 3500 + 70 * [...text].length));
}

/** The phase a final event moves a streaming bar to; null when nothing is left to show. */
function settle(bar: Bar, e: LineEvent): Bar | null {
  if (!e.final) return bar;
  if (e.sticker) bar = { ...bar, sticker: e.sticker };
  if (e.saved === false) bar = { ...bar, unsaved: true };
  if (e.error) return { ...bar, phase: 'error', error: e.error, left: ERROR_MS };
  if (!bar.text.trim() && !bar.sticker) return null;
  if (e.cancelled) return { ...bar, phase: 'interrupted', left: INTERRUPTED_MS };
  return { ...bar, phase: 'linger', left: lingerMs(bar.text) };
}

const order = (bars: Bar[]) => [...bars.filter((b) => b.kind === 'main'), ...bars.filter((b) => b.kind === 'side')];

function add(s: CommState, fresh: Bar): Pick<CommState, 'bars' | 'before' | 'closed'> {
  // A new main line replaces the main bar; a side session supersedes the one before it.
  const gone = s.bars.filter((b) => b.kind === fresh.kind);
  const before = fresh.kind === 'main' ? gone.filter((b) => b.text.trim() || b.sticker) : [];
  // Words still on their way for a replaced line must not take the bar back. One without a word yet may still answer, unless the
  // user's new main turn replaced it, which ends it in agentd.
  const over = gone.filter((b) => isLive(b) && (b.text.trim() || b.sticker || (fresh.phase === 'thinking' && fresh.kind === 'main')));
  return {
    bars: order([...s.bars.filter((b) => b.kind !== fresh.kind), fresh]),
    before: before.length ? [...s.before, ...before].slice(-BEFORE_KEEP) : s.before,
    closed: over.length ? [...s.closed, ...over.map((b) => b.id)] : s.closed,
  };
}

function onLine(s: CommState, e: LineEvent): CommState {
  if (e.quiet) return s;
  const id = e.line_id;
  const run = e.lane === 'agent' ? (e.final ? (s.run === id ? null : s.run) : id) : s.run;
  if (s.closed.includes(id)) return e.final ? { ...s, run, closed: s.closed.filter((x) => x !== id) } : s;
  const old = s.bars.find((b) => b.id === id);
  const said = { speak: e.speak, utterance: e.utterance_id ?? old?.utterance, phase: 'streaming' as const, error: null, left: Infinity };
  if (old) {
    const waiting = old.phase === 'thinking';
    if (waiting ? !e.text_delta && !e.final : old.phase !== 'streaming') return { ...s, run };
    const text = old.text + e.text_delta;
    const blank = waiting && !text.trim();
    // An accepted turn that ends without a word or an error: the model sent nothing, and the bar must not just vanish.
    const empty = blank && e.final && !e.error && !e.cancelled && !e.sticker;
    const next = settle({ ...old, ...said, text, ...(blank && !e.sticker && { phase: 'thinking' as const }) }, empty ? { ...e, error: EMPTY } : e);
    return { ...s, run, bars: s.bars.flatMap((b) => (b !== old ? [b] : next ? [next] : [])) };
  }
  if (!e.text_delta && !(e.final && (e.error || e.sticker))) return { ...s, run };
  const thought = e.reason?.code === 'thought';
  const kind = !thought && (e.lane === 'side' || (e.lane === 'character' && s.run !== null)) ? 'side' : 'main';
  const fresh = settle({ ...said, id, kind, text: e.text_delta, reason: e.reason ?? null, held: false, conversation: e.conversation_id, offer: e.offer, reply: e.reply }, e);
  if (thought && s.bars[0] && !isThought(s.bars[0])) return { ...s, run, waiting: fresh };
  return fresh ? { ...s, ...add(s, fresh), run } : { ...s, run };
}

function onAccepted(s: CommState, { id, side, plugin, conversation }: Extract<CommAction, { type: 'accepted' }>): CommState {
  if (s.bars.some((b) => b.id === id)) return s;
  const kind = side ? 'side' : 'main';
  const fresh: Bar = { id, kind, text: '', phase: 'thinking', reason: null, error: null, held: false, left: Infinity, plugin, conversation };
  return { ...s, ...add(s, fresh) };
}

/** She is still thinking or saying it. */
export const isLive = (b: Bar) => b.phase === 'thinking' || b.phase === 'streaming';

function onLost(s: CommState): CommState {
  if (s.run === null && !s.bars.some(isLive)) return s;
  const bars = s.bars.map((b): Bar => (isLive(b) ? { ...b, phase: 'error', error: LOST, left: ERROR_MS } : b));
  return { ...s, bars, run: null };
}

function onDeleted(s: CommState, deletion: Deletion): CommState {
  const keep = (b: Bar) => b.conversation !== deletion.conversation;
  const gone = s.bars.filter((b) => !keep(b));
  return {
    bars: s.bars.filter(keep), waiting: s.waiting && keep(s.waiting) ? s.waiting : null, before: s.before.filter(keep),
    run: gone.some((b) => b.id === s.run) ? null : s.run,
    closed: [...s.closed, ...gone.filter(isLive).map((b) => b.id)], deleted: [...s.deleted, deletion],
  };
}

function onTick(s: CommState, dt: number): CommState {
  let changed = false;
  const bars: Bar[] = [];
  for (const b of s.bars) {
    if (isLive(b) || (b.phase !== 'fading' && b.held)) {
      bars.push(b);
      continue;
    }
    changed = true;
    const left = b.left - dt;
    if (left > 0) bars.push({ ...b, left });
    else if (b.phase !== 'fading') bars.push({ ...b, phase: 'fading', left: FADE_MS });
  }
  return changed ? { ...s, bars } : s;
}

export function commReducer(was: CommState, a: CommAction): CommState {
  const s = reduce(was, a);
  return s.waiting && s.bars.length === 0 ? { ...s, bars: [s.waiting], waiting: null } : s;
}

function reduce(s: CommState, a: CommAction): CommState {
  switch (a.type) {
    case 'line':
      return onLine(s, a.line);
    case 'accepted':
      return onAccepted(s, a);
    case 'asking':
      return s.bars.some((b) => b.id === a.id && !b.text.trim()) ? { ...s, bars: s.bars.filter((b) => b.id !== a.id) } : s;
    case 'network':
      return { ...s, bars: s.bars.map((b) => (b.id === a.id ? { ...b, offline: a.offline } : b)) };
    case 'tick':
      return onTick(s, a.dt);
    case 'hold':
      if (!s.bars.some((b) => b.id === a.id && b.held !== a.held)) return s;
      return { ...s, bars: s.bars.map((b) => (b.id === a.id ? { ...b, held: a.held } : b)) };
    case 'close': {
      const bar = s.bars.find((b) => b.id === a.id);
      if (!bar) return s;
      return { ...s, bars: s.bars.filter((b) => b.id !== a.id), closed: isLive(bar) ? [...s.closed, a.id] : s.closed };
    }
    case 'lost':
      return onLost(s);
    case 'deleted':
      return onDeleted(s, a);
  }
}

/** /feedback counts proactive lines only: a tap line answers the user, and the day's first greeting (`ritual`) asks for none. */
export const asksFeedback = (r: LineReason | null) => r != null && r.code !== 'ritual' && r.code !== 'tap';
