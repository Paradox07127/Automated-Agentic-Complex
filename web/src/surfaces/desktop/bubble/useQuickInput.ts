import { useEffect, useRef, useState } from 'react';
import { getBridge, type SayReplyTo, type SayRequest, type SayResult } from '../../../bridge';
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
  conversation?: string | undefined;
  /** /feed id of the acceptance, which can reach the bubble after the send returns. */
  cursor?: string | undefined;
  /** Its answer shows in the chat page alone. */
  quiet?: boolean | undefined;
  request: SayRequest;
}

export function sentLine({ line, conversation, cursor, quiet }: Extract<SayResult, { ok: true }>, request?: SayRequest): SentLine | undefined {
  return line && request ? { line, conversation, cursor, quiet, request } : undefined;
}

/** 快速输入, a capsule alone or the talk window's foot; its attachment stays until ✕ or a sent line. */
export function useQuickInput() {
  const attachment = useAttachment();
  const [dropped, setDropped] = useState<Attachment | null>(null);
  const [open, setOpen] = useState<OpenInput | null>(null);
  const [error, setError] = useState<string | null>(null);
  const opens = useRef(0);
  /** A card's field has the panel's key, with no input. */
  const lent = useRef(false);

  useEffect(
    () =>
      getBridge().desktop.onCommand((c) => {
        if (c.kind !== 'open' || c.mode !== 'input') return;
        lent.current = false;
        const n = (opens.current += 1);
        setError(null);
        setOpen((o) => ({ n, prefill: c.prefill, quote: o?.quote, replyTo: o?.replyTo }));
      }),
    [],
  );

  return {
    open,
    unquote: () => setOpen((o) => o && { n: o.n, prefill: o.prefill }),
    /** Native gives the panel the key for a card's field; `takeBack` once the card is done with it. Beside the open input the key stays with the panel. */
    lend: () => {
      lent.current = !open;
      getBridge().window.takeKey();
    },
    takeBack: () => {
      if (lent.current) getBridge().window.releaseKey();
      lent.current = false;
    },
    error,
    attachment: attachment === dropped ? null : attachment,
    drop: () => setDropped(attachment),
    /** Unfolds it here at once and asks native for the key; the next line sent answers `replyTo`, whose words are `quote`. */
    unfold: (o: Omit<OpenInput, 'n'> = {}) => {
      const n = (opens.current += 1);
      lent.current = false;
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
