import { useEffect, type RefObject } from 'react';
import { isTyping } from './overlay';

export const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

export function tabStops(root: Element): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((control) => control.tabIndex >= 0);
}

/** False after a click (design/keyboardFocus.ts): moving the focus then would light a control the pointer is not on. */
const byKey = () => 'keyboard' in document.documentElement.dataset;

/** Moves a keyboard user's focus to the page's title. */
export function focusTitle() {
  if (byKey()) document.querySelector<HTMLElement>('[data-page-title]')?.focus();
}

function takes(control: HTMLElement): boolean {
  control.focus();
  return document.activeElement === control;
}

/** In sight, so the page does not scroll away, and no field, whose value the next key would change. */
function fits(control: HTMLElement): boolean {
  if (isTyping(control)) return false;
  const { left, top, width, height } = control.getBoundingClientRect();
  return control.contains(document.elementFromPoint(left + width / 2, top + height / 2));
}

/**
 * Notes where `from` stands. The returned call focuses it again; once it is gone or off, a keyboard user gets the nearest control
 * that fits: in its row, then its list, then its page, the next before the previous; with none, the page's title.
 */
export function holdFocus(from: HTMLElement): () => void {
  const boxes: HTMLElement[] = [];
  for (let box = from.parentElement; box && box !== document.body; box = box.parentElement) boxes.push(box);
  const stops = tabStops(document.body);
  const next = stops.findIndex((n) => from.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING);
  const near = next < 0 ? stops.reverse() : [...stops.slice(next), ...stops.slice(0, next).reverse()];
  return () => {
    if (takes(from) || !byKey()) return;
    for (const box of boxes) if (box.isConnected && [...near.filter((n) => box.contains(n)), ...tabStops(box), box].some((n) => fits(n) && takes(n))) return;
    focusTitle();
  };
}

/** Keeps a keyboard user's focus in `root` when the control that has it goes or turns off. */
export function useKeepFocus(root: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const el = root.current!;
    let held: { from: HTMLElement; back: () => void } | null = null;
    const onFocus = () => {
      const from = document.activeElement;
      held = from instanceof HTMLElement && el.contains(from) ? { from, back: holdFocus(from) } : null;
    };
    onFocus();
    const watch = new MutationObserver(() => {
      if (held && document.activeElement === document.body && (!held.from.isConnected || held.from.matches(':disabled'))) held.back();
    });
    document.addEventListener('focusin', onFocus);
    watch.observe(el, { childList: true, subtree: true, attributeFilter: ['disabled'] });
    return () => {
      document.removeEventListener('focusin', onFocus);
      watch.disconnect();
    };
  }, [root]);
}

/** Once the page is drawn again, moves a keyboard user's focus to what `selector` names. */
export function focusNext(selector: string) {
  requestAnimationFrame(() => byKey() && document.querySelector<HTMLElement>(selector)?.focus());
}
