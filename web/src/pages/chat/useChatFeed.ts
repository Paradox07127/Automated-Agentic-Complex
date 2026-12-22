import { useCallback, useEffect, useRef, useState } from 'react';
import { getBridge, type StreamEvent } from '../../bridge';
import type { Message } from '../../domain';
import type { WireGuideAction } from '../../domain/wire/context';
import type { SendOptions } from './Composer';

/** A line sent from here, from its send until its turn shows up in `/turns`; until its 202 `line_id` is a local id. */
export interface LiveReply {
  line_id: string;
  /** The local id it showed under before its 202; kept as its React key. */
  key?: string;
  /** The conversation it was sent to (null until a first line has opened one); another conversation does not show it. */
  conversation_id: string | null;
  /** Sent with no topic yet: the `newTopic` key it was sent from, where it shows until the list names the topic it opened. */
  opened?: string;
  run_id: string | null;
  generation: number;
  /** What the user sent, with which options, and when. */
  said: string;
  options: SendOptions;
  at: number;
  /** Sent while the foreground run worked: agentd answers it in a read-only side session (server.py say()). */
  side: boolean;
  /** `line` text_delta so far. */
  text: string;
  /** `agent_item` assistant_text deltas, shown until the line brings text. */
  items: string;
  final: boolean;
  error: string | null;
  /** Its run's failed `agent_run` (classify_failure() in harness/transport.py); the line itself carries only `error`. */
  failure?: { code: string | null; public_message: string | null; retryable: boolean; detail: string | null };
  /** The line's failure as the model service reported it, credentials removed; null when agentd sent none. */
  detail?: string | null;
  provider?: string | null;
  account_label?: string | null;
  cancelled: boolean;
  /** Its run stopped to ask the user a question (`agent_run` waiting_user): the line then ends with no words. */
  asking?: boolean;
  /** Interactive guide action cards emitted on the final line event. */
  guide_actions?: readonly WireGuideAction[];
  /** A deterministic command's local confirmation in place of a reply; such an entry is final from the start. */
  note?: string;
}

/** The end of this conversation's latest run (`agent_run` with a terminal phase), until the next line or run starts. */
interface RunEnd {
  run_id: string;
  phase: string;
  outcome: string | null;
}

interface FeedHandlers {
  /** A line of this conversation ended: re-read its turns and the list. */
  turns: () => void;
  /** A run, request or delivery changed: re-read the task reads. */
  tasks: () => void;
  /** The feed lost events: re-read everything. */
  reload: () => void;
}

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
/** The feed events this page reads: replies, run items and ends, interactions and deliveries. */
const EVENTS = new Set(['line', 'agent_item', 'agent_run', 'agent_interaction', 'delivery', 'background_job', 'turn_accepted']);

type Data = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

type LineUpdate = Pick<LiveReply, 'text' | 'final' | 'error' | 'cancelled' | 'provider' | 'account_label' | 'guide_actions'>;
const EARLY_LINES = 12;
/** The newest auto allowance rows the conversation shows. */
const ALLOWED_ROWS = 100;
/** The error of a line that was open when agentd restarted; the desktop bubble's `LOST`. */
const LOST = 'feed_lost';
/** The error of a line that was open when the shell found agentd stopped (backoff or failed). */
const STOPPED = 'backend_stopped';

/** Ends an open line as failed with `code`, which 重试 may send again. */
const endWith = (code: string) => (r: LiveReply): LiveReply => (r.final ? r : { ...r, final: true, error: code, failure: { code, public_message: null, retryable: true, detail: null } });

/** `/feed` for one conversation: live replies, the latest run end, and whether live text has gaps. `down`: agentd is not
 *  running, so no open line will end on its own. */
export function useChatFeed(conv: string | null, handlers: FeedHandlers, down = false) {
  const [replies, setReplies] = useState<LiveReply[]>([]);
  const [runEnd, setRunEnd] = useState<RunEnd | null>(null);
  /** The replies still streaming when the feed last lost events, by `key ?? line_id` (a 202 changes `line_id`, not that). */
  const [gapped, setGapped] = useState<ReadonlySet<string>>(new Set());
  const [allowedTools, setAllowedTools] = useState<Array<Extract<Message, { kind: 'tool' }>>>([]);
  const convRef = useRef(conv);
  const on = useRef(handlers);
  const live = useRef(replies);
  const early = useRef(new Map<string, LineUpdate>());
  const pendingSends = useRef(new Set<string>());
  useEffect(() => {
    on.current = handlers;
    live.current = replies;
  });

  useEffect(() => {
    convRef.current = conv;
    setRunEnd(null);
    setGapped(new Set());
    setAllowedTools([]);
  }, [conv]);

  useEffect(() => {
    const onEvent = (e: StreamEvent) => {
      if (e.event === 'reset') ended();
      if (e.event === 'reset' || e.event === 'gap') return lost();
      if (!EVENTS.has(e.event)) return;
      let d: Data;
      try { d = JSON.parse(e.data) as Data; } catch { return lost(); }
      if (d == null || typeof d !== 'object') return lost();
      const mine = d.conversation_id === convRef.current;
      switch (e.event) {
        case 'line': {
          const id = str(d.line_id);
          const delta = str(d.text_delta) ?? '';
          const actions = Array.isArray(d.guide_actions) ? (d.guide_actions as WireGuideAction[]) : undefined;
          const finish = d.final === true ? { final: true, error: str(d.error), detail: str(d.detail), provider: str(d.provider), account_label: str(d.account_label), cancelled: d.cancelled === true, ...(actions?.length ? { guide_actions: actions } : {}) } : {};
          if (id) {
            if (pendingSends.current.size > 0) {
              const previous = early.current.get(id) ?? { text: '', final: false, error: null, cancelled: false };
              early.current.set(id, { ...previous, text: previous.text + delta, ...finish });
              if (early.current.size > EARLY_LINES) early.current.delete(early.current.keys().next().value!);
            }
            setReplies((rs) => (rs.some((r) => r.line_id === id) ? rs.map((r) => r.line_id === id ? { ...r, text: r.text + delta, ...finish } : r) : rs));
          }
          if (d.final === true && (mine || d.conversation_id == null)) on.current.turns();
          return;
        }
        case 'agent_item': {
          const run = str(d.run_id);
          if (d.kind !== 'assistant_text' || d.status !== 'delta' || d.work_kind !== 'foreground' || !run) return;
          const ours = (r: LiveReply) => r.run_id === run && !r.final;
          setReplies((rs) => (rs.some(ours) ? rs.map((r) => (ours(r) ? { ...r, items: r.items + (str(d.text_delta) ?? '') } : r)) : rs));
          return;
        }
        case 'agent_run': {
          const phase = str(d.phase);
          const run = str(d.run_id);
          if (phase === 'failed' && run) {
            const failure = { code: str(d.code), public_message: str(d.public_message), retryable: d.retryable === true, detail: str(d.detail) };
            setReplies((rs) => rs.map((r) => (r.run_id === run ? { ...r, failure } : r)));
          }
          if (phase === 'waiting_user' && run) setReplies((rs) => rs.map((r) => (r.run_id === run ? { ...r, asking: true } : r)));
          if (!phase || !run || d.work_kind === 'semantic') return;
          if (mine && d.work_kind !== 'background' && TERMINAL.has(phase)) setRunEnd({ run_id: run, phase, outcome: str(d.outcome) });
          if (mine && d.work_kind !== 'background' && phase === 'running') setRunEnd(null);
          if (TERMINAL.has(phase) || phase === 'running' || phase === 'waiting_user') on.current.tasks();
          return;
        }
        case 'agent_interaction':
          if (mine && d.state === 'allowed_session' && d.session_allowed === true && typeof d.tool === 'string') {
            setAllowedTools((rows) => [...rows, { kind: 'tool' as const, at: Number(d.at) * 1000,
              label: [str(d.server), d.tool].filter(Boolean).join('/'), ms: 0, summary: '', sessionAllowed: true }].slice(-ALLOWED_ROWS));
          }
          on.current.tasks();
          return;
        case 'delivery':
        case 'background_job':
        case 'turn_accepted':
          on.current.tasks();
          return;
      }
    };
    const lost = () => {
      setGapped(new Set(live.current.filter((r) => !r.final).map((r) => r.key ?? r.line_id)));
      on.current.reload();
    };
    // After a reset no open line ever ends; live.current is set at once so that lost() sees none still coming.
    const ended = () => {
      live.current = live.current.map(endWith(LOST));
      setReplies((rs) => rs.map(endWith(LOST)));
    };
    return getBridge().feed.subscribe(onEvent, lost);
  }, []);

  useEffect(() => {
    if (!down) return;
    live.current = live.current.map(endWith(STOPPED));
    setReplies((rs) => rs.map(endWith(STOPPED)));
  }, [down]);

  const add = useCallback((r: Omit<LiveReply, 'text' | 'items' | 'final' | 'error' | 'cancelled'>) => {
    pendingSends.current.add(r.line_id);
    setRunEnd(null);
    setReplies((rs) => [...rs, { ...r, text: '', items: '', final: r.note != null, error: null, cancelled: false }]);
  }, []);

  /** Puts `r` on the entry added under the local `id`, in place; `null` takes the entry back out. */
  const settle = useCallback((id: string, r: Partial<LiveReply> | null) => {
    if (r == null || r.line_id || r.note != null) pendingSends.current.delete(id);
    const beforeAck = r?.line_id ? early.current.get(r.line_id) : undefined;
    if (r?.line_id) early.current.delete(r.line_id);
    setReplies((rs) => (r ? rs.map((x) => (x.line_id === id ? { ...x, ...r, ...beforeAck, key: id, final: x.final || r.note != null || beforeAck?.final === true } : x)) : rs.filter((x) => x.line_id !== id)));
  }, []);

  /** Lets go of the entries with these line ids, which the page shows no more. */
  const drop = useCallback((ids: ReadonlySet<string>) => setReplies((rs) => rs.filter((r) => !ids.has(r.line_id))), []);

  const incomplete = replies.some((r) => !r.final && gapped.has(r.key ?? r.line_id));
  return { replies, runEnd, incomplete, allowedTools, add, settle, drop };
}
