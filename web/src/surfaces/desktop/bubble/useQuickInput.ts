import { useCallback, useEffect, useRef, useState } from 'react';
import { getBridge, type SayReplyTo, type SayRequest } from '../../../bridge';
import type { Bar } from '../comm/commReducer';
import { useAttachment, type Attachment } from '../cmd/input/selection';
import { sentAt } from './useTalkLog';
import { why } from './why';

/** One unfolding of 快速输入; `n` counts them, so each open starts its box afresh. */
export interface OpenInput {
  n: number;
  prefill?: string;
  /** The bubble line 回复 quotes. */
  quote?: string;
  /** The line or thought 回复 answers. */
  replyTo?: SayReplyTo;
}

/** A line that went out: the id of her answer and what 重试 sends again. */
export interface SentLine {
  line: string;
  request: SayRequest;
}

/** A row of the 通讯窗's log: a line the user sent, or one of hers (a line or a thought) as it last showed; `at` is when it first came. */
export type CommEntry = { kind: 'you'; id: number; text: string; sent?: SentLine | undefined } | { kind: 'her'; of: SayReplyTo['kind']; bar: Bar; at: number };

/** Three rounds of the user's line and her answer. */
const KEEP = 6;

/** Her finished line or thought as the log keeps it when no reducer bar carries it. */
export const saidBar = (id: string, text: string): Bar => ({
  id, kind: 'main', text, phase: 'linger', reason: null, error: null, held: false, left: 0, total: 0,
});

/**
 * 快速输入 as the 通讯窗: native's `{kind:'open', mode:'input'}` unfolds it with the selection or scope sent just before;
 * esc or ✕ folds it and hands the key back. Its log of the last three rounds stays with the page until 结束.
 * The attachment stays until ✕ or a sent line.
 */
export function useQuickInput(initialLog: CommEntry[] = []) {
  const attachment = useAttachment();
  const [dropped, setDropped] = useState<Attachment | null>(null);
  const [open, setOpen] = useState<OpenInput | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [log, setLog] = useState(initialLog);
  const opens = useRef(0);
  const sent = useRef(0);

  useEffect(
    () =>
      getBridge().desktop.onCommand((c) => {
        if (c.kind !== 'open' || c.mode !== 'input') return;
        const n = (opens.current += 1);
        setError(null);
        setOpen((o) => ({ n, prefill: c.prefill, quote: o?.quote, replyTo: o?.replyTo }));
      }),
    [],
  );

  /** Her line goes in by its id, in place of what it showed before. */
  const hear = useCallback((bar: Bar, of: SayReplyTo['kind'] = 'line') => {
    setLog((l) => {
      const at = l.findIndex((e) => e.kind === 'her' && e.bar.id === bar.id);
      if (at < 0) return [...l, { kind: 'her' as const, of, bar, at: Date.now() }].slice(-KEEP);
      const old = l[at]!;
      return old.kind === 'her' && old.bar === bar ? l : l.map((e, i) => (i === at && e.kind === 'her' ? { ...e, bar } : e));
    });
  }, []);

  /** The user deleted the conversation: her lines of it leave the log. */
  const forget = useCallback((conversation: string) => {
    setLog((l) => (l.some((e) => e.kind === 'her' && e.bar.conversation === conversation) ? l.filter((e) => e.kind === 'you' || e.bar.conversation !== conversation) : l));
  }, []);

  /** Unfolds it here at once and asks native for the key. */
  const unfold = (o: Omit<OpenInput, 'n'>) => {
    const n = (opens.current += 1);
    setError(null);
    setOpen({ n, ...o });
    void getBridge().desktop.action('quickInput').catch((failure: unknown) => {
      if (opens.current === n) setError(why(failure));
    });
  };

  return {
    open,
    error,
    log,
    hear,
    forget,
    attachment: attachment === dropped ? null : attachment,
    drop: () => setDropped(attachment),
    /** 回复: `quote`, the line or thought `replyTo` names, goes in the log, and the next line sent answers it. */
    reply: (quote: string, replyTo?: SayReplyTo) => {
      if (replyTo) hear(saidBar(replyTo.id, quote), replyTo.kind);
      unfold({ quote, ...(replyTo && { replyTo }) });
    },
    /** 展开全文: her line, whole, in the log. */
    expand: (bar: Bar) => {
      hear(bar);
      unfold({});
    },
    /** `since`: when the line went out. */
    said: (text: string, since: number, line?: SentLine) =>
      setLog((l) => {
        const at = sentAt(l, since);
        return [...l.slice(0, at), { kind: 'you' as const, id: (sent.current += 1), text, sent: line }, ...l.slice(at)].slice(-KEEP);
      }),
    /** 结束: the log goes, so the next open is the capsule again. */
    end: () => setLog([]),
    close: () => {
      getBridge().window.releaseKey();
      opens.current += 1;
      setError(null);
      setOpen(null);
    },
  };
}
