import { useRef } from 'react';
import type { SayReplyTo } from '../../../bridge/desktop';

/** One of her lines or thoughts the bubble showed until a newer one took its place. */
export interface PastRow {
  id: string;
  text: string;
  of: SayReplyTo['kind'];
}

/** Rows kept over her newest line: with it, three of hers at most. */
const KEEP = 2;

/**
 * Her lines and thoughts a newer one took the place of while the bubble showed them, oldest first. `shown` is what of hers
 * the bubble draws now; null while it draws something else (a card, the 通讯窗, the subtitle bar) leaves the rows as they are.
 * `clear` once what she said goes, so the next line starts alone.
 */
export function usePast(shown: PastRow[] | null) {
  const rows = useRef<PastRow[]>([]);
  const last = useRef<PastRow[]>([]);
  if (shown) {
    const now = new Set(shown.map((s) => s.id));
    // A thinking line has no words to keep.
    const left = last.current.filter((r) => !now.has(r.id) && r.text.trim() && !rows.current.some((p) => p.id === r.id));
    const next = [...rows.current, ...left].filter((r) => !now.has(r.id)).slice(-KEEP);
    if (next.length !== rows.current.length || next.some((r, i) => r !== rows.current[i])) rows.current = next;
    last.current = shown;
  }
  return {
    rows: rows.current,
    clear: () => {
      rows.current = [];
      last.current = [];
    },
  };
}
