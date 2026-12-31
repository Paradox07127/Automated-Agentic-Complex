import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';

const EDGE = 8;
const GAP = 4;
const MAX_H = 320;

/** Fixed-position box for a popup of `w`×`h` next to the trigger rect `r`: below unless only above has room, then flipped sideways when it overflows. */
export function placePopup(r: Pick<DOMRect, 'top' | 'bottom' | 'left' | 'right'>, w: number, h: number, align: 'left' | 'right', max = MAX_H): CSSProperties {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const below = vh - r.bottom - GAP - EDGE;
  const above = r.top - GAP - EDGE;
  const up = Math.min(h, max) > below && above > below;
  let left = align === 'right' ? r.right - w : r.left;
  if (align === 'left' && left + w > vw - EDGE) left = r.right - w;
  else if (align === 'right' && left < EDGE) left = r.left;
  left = Math.max(EDGE, Math.min(left, vw - EDGE - w));
  const maxHeight = Math.max(0, Math.min(max, up ? above : below));
  return up ? { left, bottom: vh - r.top + GAP, maxHeight } : { left, top: r.bottom + GAP, maxHeight };
}

const samePlace = (a: CSSProperties, b: CSSProperties) =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => b[k as keyof CSSProperties] === v);

/**
 * Theme and place of an open popup portalled to document.body, where no ancestor's overflow, isolation or z-index clips or
 * covers it; undefined until placed. It keeps the trigger's theme, and `place` re-runs through scrolling and resizing.
 */
export function usePopupLayer(open: boolean, root: RefObject<HTMLElement | null>, place: () => CSSProperties | null) {
  const [layer, setLayer] = useState<{ theme?: string; place: CSSProperties }>();

  useLayoutEffect(() => {
    if (!open) {
      setLayer(undefined);
      return;
    }
    const theme = root.current?.closest('[data-theme]')?.getAttribute('data-theme') ?? undefined;
    const update = () => {
      const p = place();
      if (p) setLayer((now) => (now && now.theme === theme && samePlace(now.place, p) ? now : { theme, place: p }));
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [open, root, place]);

  return layer;
}

/** While `on`, a press outside every one of `inside` closes; with `opener`, so does Esc, which gives the focus back to it.
 *  Both in capture: a press closes before what it lands on sees it, and Esc goes no further, to a Dialog around the popup or up a page. */
export function useAway(on: boolean, close: (e: Event) => void, inside: RefObject<HTMLElement | null>[], opener?: RefObject<HTMLElement | null>) {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!on) return;
    const away = (e: PointerEvent) => {
      if (!inside.some((r) => r.current?.contains(e.target as Node))) latest.current(e);
    };
    const esc = (e: KeyboardEvent) => {
      if (!opener || e.key !== 'Escape' || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      latest.current(e);
      opener.current?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', away, true);
    document.addEventListener('keydown', esc, true);
    return () => {
      document.removeEventListener('pointerdown', away, true);
      document.removeEventListener('keydown', esc, true);
    };
  }, [on]);
}
