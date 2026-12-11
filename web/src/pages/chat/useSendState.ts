import { useEffect, useRef, useState } from 'react';
import { secToMs, type WireTurn } from '../../domain';
import type { Failed } from './actions';
import { DEMO_FAILED_LINE } from './demo';
import type { Quote } from './Composer';
import type { QuoteFrom } from './MessageList';
import type { LiveReply } from './useChatFeed';

/** Lines that failed to send, by topic ('' for none yet), for the life of the page; an entry goes only when its resend went or the user dropped it. */
const failures = new Map<string, Failed[]>();
const DEMO_FAILED = 'demo-sendfail';

/** What the page keeps for its input: the failed lines, the receipt notice, the quote, and the text and files put into the input of one topic (the input reports them used). */
export function useSendState(q: URLSearchParams, demo: string | null, conv: string | null, character: string | null, wire: WireTurn[], replies: LiveReply[]) {
  const [, setFailures] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  /** Topics with a line on its way ('' for a line that opens one). */
  const [sendingIn, setSendingIn] = useState<string[]>([]);
  const setSending = (topic: string, on: boolean) => setSendingIn((l) => (on ? [...l, topic] : l.filter((x) => x !== topic)));
  const sending = sendingIn.includes(conv ?? '');
  const [draft, setDraft] = useState<{ text: string; topic: string | null } | null>(null);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [dropped, setDropped] = useState<{ files: File[]; topic: string | null } | null>(null);
  /** Puts `f` in its topic's list, in place of the entry with its id. */
  const setFailed = (f: Failed) => {
    const k = f.conv ?? '';
    const list = failures.get(k) ?? [];
    failures.set(k, list.some((x) => x.id === f.id) ? list.map((x) => (x.id === f.id ? f : x)) : [...list, f]);
    setFailures((n) => n + 1);
  };
  const dropFailed = (id: string) => {
    for (const [k, list] of failures) failures.set(k, list.filter((x) => x.id !== id));
    setFailures((n) => n + 1);
  };
  const seeded = useRef(false);
  useEffect(() => {
    dropFailed(DEMO_FAILED);
    seeded.current = false;
  }, [q, demo]);
  // The sendfail demo starts with a failed line in the topic that opens.
  useEffect(() => {
    if (demo !== 'sendfail' || conv == null || seeded.current) return;
    seeded.current = true;
    setFailed({ id: DEMO_FAILED, ...DEMO_FAILED_LINE, conv, character });
  }, [q, demo, conv]);
  // The newest failure of the topic on screen; the next one shows once it is resent or dropped.
  const failed = failures.get(conv ?? '')?.at(-1) ?? null;
  // The notice, the quote and what was put into the input belong to the conversation they were made in; null → id is the first line opening one.
  const shownConv = useRef(conv);
  useEffect(() => {
    if (shownConv.current != null && shownConv.current !== conv) {
      setNotice(null);
      setQuote(null);
      setDraft(null);
      setDropped(null);
    }
    shownConv.current = conv;
  }, [conv]);
  /** 引用回复 on a line in the stream: it goes by its turn, so a line with none cannot be quoted. */
  const quoteLine = (text: string, from: QuoteFrom) => {
    const turn_id = from.kind === 'ai' ? from.turn_id : wire.find((t) => (t.source === 'text' || t.source === 'voice') && t.user_text === text && secToMs(t.started_at) === from.at)?.turn_id;
    if (turn_id) setQuote({ text, turn_id, part: from.kind === 'ai' ? 'reply' : 'user' });
  };
  /** The same on the live tail: a reply's line_id is its turn_id once agentd answered the send. */
  const quoteLive = (text: string) => {
    const r = replies.find((x) => x.said === text || (x.text || x.items) === text);
    if (r && !r.line_id.startsWith('local-')) setQuote({ text, turn_id: r.line_id, part: r.said === text ? 'user' : 'reply' });
  };
  return { failed, setFailed, dropFailed, notice, setNotice, sending, setSending, draft, setDraft, quote, setQuote, dropped, setDropped, quoteLine, quoteLive };
}
