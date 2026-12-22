import { useEffect, useMemo, type RefObject } from 'react';
import { turnsToMessages, type WireTurn } from '../../domain';
import { useBottomPin } from './useBottomPin';

/** The stream rests at the bottom, or, when a link names a turn (`aim`) of the pages read so far, on that turn's reply (the one marked `data-sel`). */
export function useStreamScroll(scroller: RefObject<HTMLDivElement | null>, aim: string | null, wire: WireTurn[], conv: string | null) {
  // A turn with no reply row (completed with an empty reply) has nothing to rest on.
  const aimed = useMemo(() => aim != null && turnsToMessages(wire).some((m) => m.kind === 'ai' && m.turn_id === aim), [aim, wire]);
  useBottomPin(scroller, !aimed, [conv]);
  useEffect(() => {
    const box = scroller.current;
    const mark = box?.querySelector<HTMLElement>('[data-kind="ai"][data-sel]');
    if (box && mark) box.scrollTop += mark.getBoundingClientRect().top - box.getBoundingClientRect().top - (box.clientHeight - mark.offsetHeight) / 2;
  }, [aimed ? aim : null, conv]);
}
