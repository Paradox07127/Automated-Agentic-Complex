import { useRef, useState } from 'react';
import type { SayReplyTo } from '../../../bridge/desktop';
import type { Bar, Deletion } from '../comm/commReducer';
import type { SentLine } from './useQuickInput';

/** A row of the talk: one of her lines or thoughts as it last showed, or a line the user sent; `at` is when it first came. */
export type TalkRow = HerRow | { kind: 'you'; id: string; text: string; at: number; sent?: SentLine | undefined };
export type HerRow = Heard & { kind: 'her'; at: number };

/** One of hers heard now. */
export interface Heard {
  of: SayReplyTo['kind'];
  bar: Bar;
}

interface TalkLog {
  rows: readonly TalkRow[];
  /** From this time the rows are gone; Infinity until what she said stops showing. */
  until: number;
  /** When what shows now began: the rows before it were put away and came back with it. */
  from: number;
}

/** Rows kept; the window shows about five and scrolls to the rest. */
const TALK_KEEP = 12;
/** How long the rows stay once nothing of hers shows. */
const TALK_TTL_MS = 90_000;

const EMPTY_TALK: TalkLog = { rows: [], until: Infinity, from: 0 };

export const rowId = (r: TalkRow) => (r.kind === 'her' ? r.bar.id : r.id);

/** Her finished line or thought where no reducer bar carries it. */
export const saidBar = (id: string, text: string, conversation?: string): Bar => ({
  id, kind: 'main', text, phase: 'linger', reason: null, error: null, held: false, left: 0, conversation,
});

const same = (a: Bar, b: Bar) => a === b || (a.text === b.text && a.phase === b.phase && a.error === b.error && a.offline === b.offline && a.sticker === b.sticker);

const put = (rows: readonly TalkRow[], row: TalkRow, at: number) => [...rows.slice(0, at), row, ...rows.slice(at)].slice(-TALK_KEEP);

/** Where a line the user sent at `since` goes: above her answer (`line`) that came before the send returned, else above her
 *  lines that came since and still think; one that already thought then answers an earlier line. */
function sentAt(rows: readonly TalkRow[], since: number, line?: string): number {
  const answer = rows.findIndex((r) => r.kind === 'her' && r.bar.id === line);
  if (answer >= 0) return answer;
  let at = rows.length;
  while (at > 0) {
    const r = rows[at - 1]!;
    if (r.kind !== 'her' || r.bar.phase !== 'thinking' || r.at < since) break;
    at -= 1;
  }
  return at;
}

/** Her lines and thoughts heard now, by id: a known one takes its newer words in place, a new one goes last at `now`. */
function talkHear(rows: readonly TalkRow[], heard: readonly Heard[], now: number): readonly TalkRow[] {
  let next = rows;
  for (const { of, bar } of heard) {
    const at = next.findIndex((r) => r.kind === 'her' && r.bar.id === bar.id);
    const old = next[at];
    if (old?.kind !== 'her') next = put(next, { kind: 'her', of, bar, at: now }, next.length);
    else if (!same(old.bar, bar)) next = next.map((r, i) => (i === at ? { ...old, bar } : r));
  }
  return next;
}

/** The talk, oldest first: what the bubble and the window it grows into show. `hear` and `forget` run during render; `hide`
 *  when what she said goes, `clear` when the user puts it away. */
export function useTalkLog() {
  const log = useRef(EMPTY_TALK);
  const sent = useRef(0);
  const [, bump] = useState(0);
  const [api] = useState(() => {
    let shown = false;
    const live = (now: number) => (now > log.current.until ? EMPTY_TALK : log.current);
    /** The log as it shows again. */
    const showing = ({ rows, until, from }: TalkLog, now: number): TalkLog => ({ rows, until: Infinity, from: until === Infinity ? from : now });
    return {
      rows: () => log.current.rows,
      /** `open`: the input is open, which keeps the rows. */
      hear: (heard: readonly Heard[], open: boolean, now = Date.now()) => {
        shown = open || heard.length > 0;
        const was = live(now);
        const next = shown ? showing(was, now) : was;
        return (log.current = { ...next, rows: talkHear(was.rows, heard, now) });
      },
      /** `since`: when the line went out. */
      said: (text: string, since: number, line?: SentLine) => {
        const now = Date.now();
        const was = live(now);
        const next = shown ? showing(was, now) : Number.isFinite(was.until) ? was : { ...was, until: now + TALK_TTL_MS };
        const you = { kind: 'you', id: `you:${(sent.current += 1)}`, text, at: now, sent: line } as const;
        log.current = { ...next, rows: put(next.rows, you, sentAt(next.rows, since, line?.line)) };
        bump((n) => n + 1);
      },
      /** Nothing of hers shows from now: the rows stay TALK_TTL_MS for her next line to come back with. */
      hide: () => {
        shown = false;
        log.current = { ...log.current, until: Date.now() + TALK_TTL_MS };
      },
      clear: () => {
        shown = false;
        log.current = EMPTY_TALK;
        bump((n) => n + 1);
      },
      /** Both sides of a turn go. A send without a topic can still be paired with her answer by line id. */
      forget: (deletion: Deletion) => {
        const gone = new Set(log.current.rows.flatMap((r) => r.kind === 'her' && r.bar.conversation === deletion.conversation ? [r.bar.id] : []));
        const rows = log.current.rows.filter((r) => r.kind === 'her' ? !gone.has(r.bar.id)
          : r.sent?.conversation !== deletion.conversation && !(r.sent && !r.sent.conversation && gone.has(r.sent.line)));
        log.current = rows.length ? { ...log.current, rows } : EMPTY_TALK;
        return gone;
      },
    };
  });
  return api;
}
