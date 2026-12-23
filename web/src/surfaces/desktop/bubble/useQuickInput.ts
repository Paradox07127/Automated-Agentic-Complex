import { useEffect, useRef, useState } from 'react';
import { getBridge, type SayReplyTo, type SayRequest } from '../../../bridge';
import { reasonOrOff } from '../reason';
import { useAttachment, type Attachment } from '../cmd/input/selection';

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

/** 快速输入, a capsule alone or the talk window's foot; its attachment stays until ✕ or a sent line. */
export function useQuickInput() {
  const attachment = useAttachment();
  const [dropped, setDropped] = useState<Attachment | null>(null);
  const [open, setOpen] = useState<OpenInput | null>(null);
  const [error, setError] = useState<string | null>(null);
  const opens = useRef(0);
  /** A card's field has the panel's key, with no input: `asked` until native's `open` for it came. */
  const lent = useRef<'asked' | 'held' | null>(null);

  useEffect(
    () =>
      getBridge().desktop.onCommand((c) => {
        if (c.kind !== 'open' || c.mode !== 'input') return;
        if (lent.current === 'asked') return void (lent.current = 'held');
        lent.current = null;
        const n = (opens.current += 1);
        setError(null);
        setOpen((o) => ({ n, prefill: c.prefill, quote: o?.quote, replyTo: o?.replyTo }));
      }),
    [],
  );

  return {
    open,
    /** Native gives the panel the key for a card's field; `takeBack` once the card is done with it. */
    lend: () => {
      if (open || lent.current === 'asked') return;
      lent.current = 'asked';
      void getBridge().desktop.action('quickInput').catch((failure: unknown) => {
        lent.current = null;
        setError(reasonOrOff(failure));
      });
    },
    takeBack: () => {
      if (lent.current) getBridge().window.releaseKey();
      lent.current = null;
    },
    error,
    attachment: attachment === dropped ? null : attachment,
    drop: () => setDropped(attachment),
    /** Unfolds it here at once and asks native for the key; the next line sent answers `replyTo`, whose words are `quote`. */
    unfold: (o: Omit<OpenInput, 'n'> = {}) => {
      const n = (opens.current += 1);
      setError(null);
      setOpen({ n, ...o });
      void getBridge().desktop.action('quickInput').catch((failure: unknown) => {
        if (opens.current === n) setError(reasonOrOff(failure));
      });
    },
    close: () => {
      getBridge().window.releaseKey();
      opens.current += 1;
      setError(null);
      setOpen(null);
    },
  };
}
