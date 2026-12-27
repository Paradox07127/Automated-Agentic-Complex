import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { post, seg } from '../../bridge/agentd';
import { secToMs, type WireTurn } from '../../domain';
import { keepsPage } from '../../shell/pageInUse';
import type { Failed } from './actions';
import type { ComposerDraft, Quote } from './Composer';
import type { QuoteFrom } from './TextMessage';
import type { LiveReply } from './useChatFeed';

// A send may settle after the page that started it has been replaced.
const listeners = new Set<() => void>();
export const watchInput = (changed: () => void) => {
  listeners.add(changed);
  return () => void listeners.delete(changed);
};
export const inputChanged = () => listeners.forEach((notify) => notify());

/** Lines that failed to send, by topic (`newTopic` for none yet), for the life of the page; an entry goes only when its resend went or the user dropped it. */
const failures = new Map<string, Failed[]>();
keepsPage(() => failures.size > 0);
const put = (k: string, list: Failed[]) => (list.length > 0 ? failures.set(k, list) : failures.delete(k));

/** Lets go of files no message took; agentd keeps what a run, a job or a reminder was given. One that stays is read by nobody. */
export const releaseScope = (id: string) => void post(`/agent/scopes/${seg(id)}/revoke`, { unused: true }).catch(() => {});

/** Topics the user deleted: a line of theirs that fails later is not kept. */
export const deletedTopics = new Set<string>();

/** A deleted topic's failed lines go with it. */
export function forgetFailures(conv: string) {
  for (const f of failures.get(conv) ?? []) if (f.options?.scope_id) releaseScope(f.options.scope_id);
  const removed = failures.delete(conv);
  if (removed) inputChanged();
  return removed;
}

/** The key that stands for `character`'s topic while she has none: her input, sending line and failures are kept under it until her first line opens one. */
export const newTopic = (character: string | null) => `new:${character ?? ''}`;

/** What the page keeps for its input: the failed lines, the receipt notice, the quote, and the text and files put into the input of one topic (the input reports them used). */
export function useSendState(conv: string | null, character: string | null, wire: WireTurn[]) {
  const slot = conv ?? newTopic(character);
  const [notice, setNotice] = useState<string | null>(null);
  /** Topics with a line on its way. */
  const [sendingIn, setSendingIn] = useState<string[]>([]);
  const setSending = (topic: string, on: boolean) => setSendingIn((l) => (on ? [...l, topic] : l.filter((x) => x !== topic)));
  const sending = sendingIn.includes(slot);
  const [draft, setDraft] = useState<ComposerDraft | null>(null);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [dropped, setDropped] = useState<{ files: File[]; topic: string | null } | null>(null);
  /** Puts `f` in its topic's list, in place of the entry with its id, wherever that entry was. */
  const setFailed = (f: Failed) => {
    const k = f.conv ?? newTopic(f.character);
    if (deletedTopics.has(k)) return f.options?.scope_id && releaseScope(f.options.scope_id);
    for (const [at, list] of failures) if (at !== k) put(at, list.filter((x) => x.id !== f.id));
    const list = failures.get(k) ?? [];
    failures.set(k, list.some((x) => x.id === f.id) ? list.map((x) => (x.id === f.id ? f : x)) : [...list, f]);
    inputChanged();
  };
  const dropFailed = (id: string) => {
    for (const [k, list] of failures) put(k, list.filter((x) => x.id !== id));
    inputChanged();
  };
  // The newest failure of the topic on screen; the next one shows once it is resent or dropped.
  const failed = useSyncExternalStore(watchInput, () => failures.get(slot)?.at(-1) ?? null);
  // The notice, the quote and what was put into the input belong to the conversation they were made in; from her `newTopic` to a topic of the same character is her first line opening one.
  const shownSlot = useRef(slot);
  useEffect(() => {
    if (shownSlot.current !== slot && shownSlot.current !== newTopic(character)) {
      setNotice(null);
      setQuote(null);
      setDraft(null);
      setDropped(null);
    }
    shownSlot.current = slot;
  }, [slot]);
  /** 引用回复 on a line in the stream: it goes by its turn, so a line with none cannot be quoted. */
  const quoteLine = useCallback((text: string, from: QuoteFrom) => {
    const turn_id = from.kind === 'ai' ? from.turn_id : wire.find((t) => (t.source === 'text' || t.source === 'voice') && t.user_text === text && secToMs(t.started_at) === from.at)?.turn_id;
    if (turn_id) setQuote({ text, turn_id, part: from.kind === 'ai' ? 'reply' : 'user' });
  }, [wire]);
  /** The same on the live tail, for the user's half or her reply of line `r` (LiveTail offers only lines whose turn is kept). */
  const quoteLive = (r: LiveReply, part: Quote['part'], text: string) => setQuote({ text, turn_id: r.line_id, part });
  return { failed, setFailed, dropFailed, notice, setNotice, sending, setSending, draft, setDraft, quote, setQuote, dropped, setDropped, quoteLine, quoteLive };
}
