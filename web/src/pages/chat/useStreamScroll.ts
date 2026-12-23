import { useEffect, useMemo, type RefObject } from 'react';
import { turnsToMessages, type WireTurn } from '../../domain';

/**
 * The stream rests at the bottom and stays there while turn tags, tool rows and the composer's hint line arrive, until the
 * user scrolls up; or, when a link names a turn (`aim`, a new object each time it is asked for) of the pages read so far, on that
 * turn's reply (marked `data-sel`) until the user is back at the bottom.
 */
export function useStreamScroll(scroller: RefObject<HTMLDivElement | null>, aim: { turn: string } | null, wire: WireTurn[], conv: string | null) {
  // A turn with no reply row (completed with an empty reply) has nothing to rest on.
  const aimed = useMemo(() => aim != null && turnsToMessages(wire).some((m) => m.kind === 'ai' && m.turn_id === aim.turn), [aim, wire]);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const place = () => {
      el.scrollTop = el.scrollHeight;
    };
    let pinned = !aimed;
    if (pinned) place();
    // Anchoring's own scroll would unpin the bottom; once the user is higher up it holds the text still while rows above take their size.
    el.style.overflowAnchor = pinned ? 'none' : '';
    // Our own scroll's event lands a frame later, after growth; only a position we did not set can unpin. The bottom always pins.
    let lastSet = el.scrollTop;
    let frame = 0;
    const onScroll = () => {
      const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 2;
      if (bottom || el.scrollTop !== lastSet) pinned = bottom;
      el.style.overflowAnchor = pinned ? 'none' : '';
    };
    const ro = new ResizeObserver(() => {
      if (!pinned || frame) return;
      // Scrolling can move a sticky child and change overflow in WebKit. Write outside observer delivery.
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (!pinned) return;
        place();
        lastSet = el.scrollTop;
      });
    });
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    el.addEventListener('scroll', onScroll);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(frame);
      el.removeEventListener('scroll', onScroll);
      el.style.overflowAnchor = '';
    };
  }, [aimed, conv]);
  useEffect(() => {
    const box = scroller.current;
    const mark = box?.querySelector<HTMLElement>('[data-kind="ai"][data-sel]');
    if (!box || !mark) return;
    // The rows around it take their real heights over the first frames after the jump, and would push it out of view.
    let left = 10;
    let frame = 0;
    const place = () => {
      box.scrollTop += mark.getBoundingClientRect().top - box.getBoundingClientRect().top - (box.clientHeight - mark.offsetHeight) / 2;
      if (--left > 0) frame = requestAnimationFrame(place);
    };
    place();
    return () => cancelAnimationFrame(frame);
  }, [aimed ? aim : null, conv]);
}
