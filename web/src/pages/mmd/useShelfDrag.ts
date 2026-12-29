import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';

/** What the pointer carries: dances, or one list by its tab. */
export interface Drag {
  kind: 'dances' | 'list';
  ids: string[];
  label: string;
}

/** Where it would land: on the key named `on`, or in the order before `before`, drawn at the edge of `mark`. */
export type Drop = { on: string } | { before: string | null; mark: string; late: boolean };

const START_PX = 6;
const EDGE_PX = 36;
const SCROLL_PX = 8;

const keyOf = (d: Drop | null) => d && ('on' in d ? d.on : `${d.mark} ${d.late}`);

/** Dragging by pointer: `start` from a pointerdown; near the upper and lower edge the scroller moves by itself; Esc gives up. */
export function useShelfDrag({ scroller, aim, onDrop }: {
  scroller: RefObject<HTMLElement | null>;
  aim: (drag: Drag, under: Element | null, x: number, y: number) => Drop | null;
  onDrop: (drag: Drag, to: Drop) => void;
}) {
  const [drag, setDrag] = useState<Drag | null>(null);
  const [to, setTo] = useState<Drop | null>(null);
  const ghost = useRef<HTMLDivElement>(null);
  const at = useRef({ x: 0, y: 0 });
  const latest = useRef({ aim, onDrop });
  latest.current = { aim, onDrop };
  const release = useRef(() => {});
  useEffect(() => () => release.current(), []);

  const follow = () => {
    if (ghost.current) ghost.current.style.translate = `${at.current.x + 14}px ${at.current.y + 10}px`;
  };
  useLayoutEffect(follow, [drag]);

  const start = (e: ReactPointerEvent, what: () => Drag) => {
    if (e.button !== 0) return;
    release.current();
    const from = { x: e.clientX, y: e.clientY };
    let live = null as Drag | null, moved = false, target = null as Drop | null, frame = 0;
    const look = () => {
      target = latest.current.aim(live!, document.elementFromPoint(at.current.x, at.current.y), at.current.x, at.current.y);
      setTo((was) => (keyOf(was) === keyOf(target) ? was : target));
    };
    const scroll = () => {
      frame = requestAnimationFrame(scroll);
      const el = scroller.current, { x, y } = at.current;
      if (!el || live!.kind !== 'dances') return;
      const r = el.getBoundingClientRect();
      const by = x < r.left || x > r.right || y < r.top - EDGE_PX || y > r.bottom + EDGE_PX ? 0 : y < r.top + EDGE_PX ? -SCROLL_PX : y > r.bottom - EDGE_PX ? SCROLL_PX : 0;
      const was = el.scrollTop;
      el.scrollTop += by;
      if (el.scrollTop !== was) look();
    };
    const stop = () => {
      live = null;
      cancelAnimationFrame(frame);
      setDrag(null);
      setTo(null);
    };
    const move = (m: PointerEvent) => {
      // The button was let go where no event of it came from.
      if (m.buttons === 0) return end();
      at.current = { x: m.clientX, y: m.clientY };
      if (!moved && Math.hypot(m.clientX - from.x, m.clientY - from.y) >= START_PX) {
        moved = true;
        live = what();
        setDrag(live);
        frame = requestAnimationFrame(scroll);
      }
      if (!live) return;
      follow();
      look();
    };
    const up = () => {
      const carried = live, landed = target;
      end();
      if (moved) {
        // The click that ends a drag picks nothing.
        const swallow = (c: Event) => c.stopPropagation();
        window.addEventListener('click', swallow, true);
        setTimeout(() => window.removeEventListener('click', swallow, true));
      }
      if (carried && landed) latest.current.onDrop(carried, landed);
    };
    const key = (k: KeyboardEvent) => {
      if (!live) return;
      k.stopPropagation();
      if (k.key !== 'Escape') return;
      k.preventDefault();
      stop();
    };
    const end = () => {
      release.current = () => {};
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', end);
      window.removeEventListener('keydown', key, true);
      if (live) stop();
    };
    release.current = end;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', end);
    window.addEventListener('keydown', key, true);
  };

  return { drag, to, ghost, start };
}
