import { useRef, useState } from 'react';
import type { SayReplyTo } from '../../../bridge/desktop';
import type { Bar } from '../comm/commReducer';

/** A row of the talk: one of her lines or thoughts as it last showed, or a line the user sent; `at` is when it first came. */
export type TalkRow =
  | { kind: 'her'; of: SayReplyTo['kind']; bar: Bar; at: number }
  | { kind: 'you'; id: string; text: string; at: number };

/** One of hers heard now. */
export interface Heard {
  of: SayReplyTo['kind'];
  bar: Bar;
}

export interface TalkLog {
  rows: readonly TalkRow[];
  /** A row that comes after this time finds the others gone; Infinity until what she said stops showing. */
  until: number;
}

/** Rows kept; the float shows about five and scrolls to the rest. */
export const TALK_KEEP = 12;
/** How long the rows stay once nothing of hers shows. */
export const TALK_TTL_MS = 90_000;

export const EMPTY_TALK: TalkLog = { rows: [], until: Infinity };

export const rowId = (r: TalkRow) => (r.kind === 'her' ? r.bar.id : r.id);

const same = (a: Bar, b: Bar) => a === b || (a.text === b.text && a.phase === b.phase && a.error === b.error);

function add(log: TalkLog, row: TalkRow, now: number): TalkLog {
  const kept = now > log.until ? [] : log.rows;
  return { rows: [...kept, row].slice(-TALK_KEEP), until: Infinity };
}

/** Her lines and thoughts heard now, by id: a known one takes its newer words in place, a new one goes last at `now`. */
export function talkHear(log: TalkLog, heard: readonly Heard[], now: number): TalkLog {
  let next = log;
  for (const h of heard) {
    const at = next.rows.findIndex((r) => r.kind === 'her' && r.bar.id === h.bar.id);
    const old = next.rows[at];
    if (old?.kind === 'her') {
      if (!same(old.bar, h.bar)) next = { ...next, rows: next.rows.map((r, i) => (i === at ? { ...old, bar: h.bar } : r)) };
    } else {
      next = add(next, { kind: 'her', of: h.of, bar: h.bar, at: now }, now);
    }
  }
  return next;
}

/** A line the user sent. */
export const talkSaid = (log: TalkLog, id: string, text: string, now: number): TalkLog => add(log, { kind: 'you', id, text, at: now }, now);

/** Nothing of hers shows from `now`: the rows stay TALK_TTL_MS for her next line to come back with. */
export const talkHide = (log: TalkLog, now: number): TalkLog => ({ ...log, until: now + TALK_TTL_MS });

/**
 * The talk the bubble shows once she has said two or more within TALK_TTL_MS: her lines and thoughts and the user's
 * lines, oldest first, TALK_KEEP at most. Rows go in by id and time, so lines that arrive in one render all stay.
 * `hear` runs during render; `hide` when what she said goes, `clear` when the user puts it away.
 */
export function useTalkLog(initial: readonly TalkRow[] = []) {
  const log = useRef<TalkLog>({ ...EMPTY_TALK, rows: initial });
  const sent = useRef(0);
  const [, bump] = useState(0);
  const [api] = useState(() => ({
    hear: (heard: readonly Heard[], now = Date.now()) => (log.current = talkHear(log.current, heard, now)).rows,
    said: (text: string) => {
      log.current = talkSaid(log.current, `you:${(sent.current += 1)}`, text, Date.now());
      bump((n) => n + 1);
    },
    hide: () => {
      log.current = talkHide(log.current, Date.now());
    },
    clear: () => {
      log.current = EMPTY_TALK;
      bump((n) => n + 1);
    },
  }));
  return api;
}
