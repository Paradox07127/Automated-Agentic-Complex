import { useEffect, useRef, useState } from 'react';
import { getBridge, type UnreadItem } from '../../../bridge';

/** How long native's `notice` line and a 屏幕识读 receipt stay. */
export const NOTICE_MS = 4000;

/** The text of native's last `notice` command, for `NOTICE_MS`; `expandStack` unfolds a folded approval; `again` is what the
 *  status chip's 未读 opened, until it goes. */
export function useCommands(): { notice: { n: number; text: string } | null; unfold: number; again: UnreadItem | null; setAgain: (item: UnreadItem | null) => void } {
  const [notice, setNotice] = useState<{ n: number; text: string } | null>(null);
  const [unfold, setUnfold] = useState(0);
  const [again, setAgain] = useState<UnreadItem | null>(null);
  const sent = useRef(0);
  useEffect(
    () =>
      getBridge().desktop.onCommand((c) => {
        if (c.kind === 'notice') setNotice({ n: (sent.current += 1), text: c.text });
        else if (c.kind === 'expandStack') setUnfold((n) => n + 1);
        else if (c.kind === 'reopen') setAgain(c.item);
      }),
    [],
  );
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(t);
  }, [notice]);
  return { notice, unfold, again, setAgain };
}
