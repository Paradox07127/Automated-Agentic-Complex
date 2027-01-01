import { useCallback, useEffect, useRef, useState } from 'react';
import { getBridge, type StreamEvent } from '../../bridge';
import { type RunTools, toolsAfter } from '../../data/runTools';
import { secToMs } from '../../domain';
import type { WireGuideAction } from '../../domain/wire/context';
import type { RunningTurn } from './useChatData';
import type { SendOptions } from './Composer';

/** A line the user said, until its turn shows up in `/turns`: sent from here (until its 202 `line_id` is a local id), or in `/turns`' `running`. */
export interface LiveReply {
  line_id: string;
  /** The local id it showed under before its 202; kept as its React key. */
  key?: string;
  retryOf?: string;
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
  final: boolean;
  error: string | null;
  /** Its run's failed `agent_run` (classify_failure() in harness/transport.py); the line itself carries only `error`. */
  failure?: { code: string | null; detail: string | null };
  /** The line's failure as the model service reported it, credentials removed; null when agentd sent none. */
  detail?: string | null;
  cancelled: boolean;
  /** agentd could not store its turn. */
  unsaved?: boolean;
  /** Its run stopped to ask the user a question (`agent_run` waiting_user): the line then ends with no words. */
  asking?: boolean;
  /** Its run lost the network and is trying again. */
  offline?: boolean;
  guide_actions?: readonly WireGuideAction[];
  /** The name of the sticker she sent with it. */
  sticker?: string;
  /** A deterministic command's local confirmation in place of a reply, '' for none; such an entry is final from the start. */
  note?: string;
}

/** The end of this conversation's latest run (`agent_run` with a terminal phase), until the next line or run starts. */
interface RunEnd {
  run_id: string;
  phase: string;
  outcome: string | null;
}

interface FeedHandlers {
  /** A line of this conversation began or ended: re-read its turns and the list. */
  turns: () => void;
  /** A run, request or piece of work changed: re-read the task reads. */
  tasks: () => void;
  /** A topic was deleted, here or elsewhere. */
  deleted: (conv: string) => void;
  /** A line began in another topic, a topic became free or was deleted, or work that keeps one busy changed: re-read the list. */
  list: () => void;
  /** A memory was taken from a talk, changed or deleted: re-read the turns that name it. */
  memory: () => void;
  /** The feed lost events: re-read everything; `running` then has the whole of each open line. */
  reload: () => void;
}

/** What a line's events so far say together. */
const joined = (parts: LineUpdate[]): LineUpdate => ({ ...(Object.assign({}, ...parts) as LineUpdate), text: parts.map((p) => p.text).join('') });

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
/** The feed events this page reads: replies, tools, run ends, questions, approvals, work, memories and topics. */
const EVENTS = new Set(['line', 'agent_run', 'agent_item', 'agent_interaction', 'approval', 'work', 'turn_accepted', 'memory', 'conversation']);

type Data = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

type LineUpdate = Pick<LiveReply, 'text'> & Partial<Pick<LiveReply, 'final' | 'error' | 'detail' | 'cancelled' | 'unsaved' | 'guide_actions' | 'sticker'>>;
/** The error of a line that was open when agentd restarted; the desktop bubble's `LOST`. */
const LOST = 'feed_lost';
/** The error of a line that was open when the shell found agentd stopped (backoff or failed). */
const STOPPED = 'backend_stopped';

/** Ends an open line as failed with `code`, which 重试 may send again. */
const endWith = (code: string) => (r: LiveReply): LiveReply => (r.final ? r : { ...r, final: true, error: code, failure: { code, detail: null } });

/** `/feed` for one conversation: live replies and the latest run end. `running`: its lines agentd was answering when `/turns`
 *  was read. `down`: agentd is not running, so no open line will end on its own. */
export function useChatFeed(conv: string | null, running: readonly RunningTurn[], handlers: FeedHandlers, down = false) {
  const [replies, setReplies] = useState<LiveReply[]>([]);
  const [runEnd, setRunEnd] = useState<RunEnd | null>(null);
  const [tools, setTools] = useState<RunTools>({});
  const convRef = useRef(conv);
  const on = useRef(handlers);
  /** The events of each open line by feed number: a 202 or `running` that names the line may come after them. */
  const heard = useRef(new Map<string, [seq: number, part: LineUpdate][]>());
  const latest = useRef(running);
  const pendingSends = useRef(new Set<string>());
  useEffect(() => {
    on.current = handlers;
  });

  /** Puts the text agentd had for its running lines, and what came after it, in place of what this page has of them. */
  const adopt = () => {
    // One of them may be the line whose 202 is still to come.
    if (pendingSends.current.size > 0) return;
    for (const w of latest.current) {
      const rest = joined((heard.current.get(w.turn_id) ?? []).flatMap(([seq, part]) => (seq > w.seq ? [part] : [])));
      const text = w.reply + rest.text;
      setReplies((rs) => (rs.some((r) => r.line_id === w.turn_id)
        ? rs.map((r) => (r.line_id === w.turn_id && !r.final ? { ...r, text } : r))
        : [...rs, { line_id: w.turn_id, conversation_id: convRef.current, run_id: w.turn_id, generation: w.generation, said: w.user_text, options: { look: false, ...(w.emote ? { emote: w.emote } : {}) }, at: secToMs(w.started_at), side: w.side, final: false, error: null, cancelled: false, ...rest, text }]));
    }
  };

  useEffect(() => {
    convRef.current = conv;
    setRunEnd(null);
  }, [conv]);

  useEffect(() => {
    latest.current = running;
    adopt();
  }, [running]);

  useEffect(() => {
    const onEvent = (e: StreamEvent) => {
      if (e.event === 'reset') {
        // After a reset no open line ever ends.
        heard.current.clear();
        setReplies((rs) => rs.map(endWith(LOST)));
      }
      if (!EVENTS.has(e.event)) return;
      if (e.event === 'agent_item') return setTools((was) => toolsAfter(was, e.data));
      let d: Data;
      try { d = JSON.parse(e.data) as Data; } catch { return lost(); }
      if (d == null || typeof d !== 'object') return lost();
      const mine = d.conversation_id === convRef.current;
      switch (e.event) {
        case 'line': {
          const id = str(d.line_id);
          const delta = str(d.text_delta) ?? '';
          const finish = d.final === true ? { final: true, error: str(d.error), detail: str(d.detail), cancelled: d.cancelled === true, unsaved: d.saved === false, guide_actions: d.guide_actions as WireGuideAction[] | undefined, sticker: str(d.sticker) ?? undefined } : {};
          if (id) {
            const parts = heard.current.get(id) ?? [];
            parts.push([Number(d.seq), { text: delta, ...finish }]);
            if (d.final === true && pendingSends.current.size === 0) heard.current.delete(id);
            else heard.current.set(id, parts);
            setReplies((rs) => (rs.some((r) => r.line_id === id) ? rs.map((r) => r.line_id === id ? { ...r, text: r.text + delta, ...finish } : r) : rs));
          }
          if (d.final === true && (mine || d.conversation_id == null)) on.current.turns();
          return;
        }
        case 'memory':
          on.current.memory();
          return;
        case 'conversation':
          if (d.action === 'deleted') {
            setReplies((rs) => rs.filter((r) => r.conversation_id !== d.conversation_id));
            on.current.deleted(String(d.conversation_id));
          }
          on.current.list();
          return;
        case 'agent_run': {
          const phase = str(d.phase);
          const run = str(d.run_id);
          if (phase === 'failed' && run) {
            const failure = { code: str(d.code), detail: str(d.detail) };
            setReplies((rs) => rs.map((r) => (r.run_id === run ? { ...r, failure } : r)));
          }
          if ((phase === 'reconnecting' || phase === 'reconnected') && run) setReplies((rs) => rs.map((r) => (r.run_id === run ? { ...r, offline: phase === 'reconnecting' } : r)));
          if (phase === 'waiting_user' && run) setReplies((rs) => rs.map((r) => (r.run_id === run ? { ...r, asking: true } : r)));
          if (!phase || !run || d.work_kind === 'semantic') return;
          if (mine && d.work_kind !== 'background' && TERMINAL.has(phase)) setRunEnd({ run_id: run, phase, outcome: str(d.outcome) });
          if (mine && d.work_kind !== 'background' && phase === 'running') setRunEnd(null);
          if (TERMINAL.has(phase) || phase === 'running' || phase === 'waiting_user') on.current.tasks();
          return;
        }
        case 'agent_interaction':
        case 'approval':
          on.current.tasks();
          return;
        case 'turn_accepted':
          on.current.tasks();
          if (mine) on.current.turns();
          else on.current.list();
          return;
        case 'work':
          // With no id many changed at once: the user took back words, a chat, the history or a folder.
          if (d.id === null) return on.current.reload();
          on.current.tasks();
          on.current.list();
          return;
      }
    };
    const lost = () => {
      setTools({});
      on.current.reload();
    };
    return getBridge().feed.subscribe(onEvent, lost);
  }, []);

  useEffect(() => {
    if (down) setReplies((rs) => rs.map(endWith(STOPPED)));
  }, [down]);

  const add = useCallback((r: Omit<LiveReply, 'text' | 'final' | 'error' | 'cancelled'>) => {
    pendingSends.current.add(r.line_id);
    setRunEnd(null);
    setReplies((rs) => [...rs, { ...r, text: '', final: r.note != null, error: null, cancelled: false }]);
  }, []);

  /** Puts `r` on the entry added under the local `id`, in place; `null` takes the entry back out. */
  const settle = useCallback((id: string, r: Partial<LiveReply> | null) => {
    if (r == null || r.line_id || r.note != null) pendingSends.current.delete(id);
    const beforeAck = r?.line_id ? joined((heard.current.get(r.line_id) ?? []).map(([, part]) => part)) : undefined;
    setReplies((rs) => (r ? rs.map((x) => (x.line_id === id ? { ...x, ...r, ...beforeAck, key: id, final: x.final || r.note != null || beforeAck?.final === true } : x)) : rs.filter((x) => x.line_id !== id)));
    adopt();
    if (pendingSends.current.size === 0) for (const [line, parts] of heard.current) if (parts.at(-1)![1].final) heard.current.delete(line);
  }, []);

  const drop = useCallback((ids: ReadonlySet<string>) => setReplies((rs) => rs.filter((r) => !ids.has(r.line_id))), []);

  return { replies, runEnd, tools, add, settle, drop };
}
