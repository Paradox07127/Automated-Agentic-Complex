import { useLayoutEffect, type RefObject } from 'react';
import type { GameClip } from '../design/gameClips.generated';
import { runsEnd, startClip } from './fx/ToggleClip';

/** Element the main-window shell provides so a dialog covers the whole window, sidebar included. */
export const MODAL_ROOT_ID = 'ef-modal-root';

const FIELD = 'input, textarea, select, [role="spinbutton"], [contenteditable]:not([contenteditable="false"])';
/** What counts as open over the page. */
export const OVERLAY = '[role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="menu"], [role="listbox"][data-overlay]';
/** Longer than any `[data-closing]` exit. */
const EXIT_MAX_MS = 1000;

export function isTyping(t: EventTarget | null): boolean {
  return t instanceof Element && t.closest(FIELD) != null;
}

/** Whether a dialog, sheet, menu or dropdown list is open; it owns the keys meanwhile. The copy left playing an exit does not count. */
export const overlayOpen = (): boolean => [...document.querySelectorAll(OVERLAY)].some((el) => !el.closest('[data-closing]'));

/** Page hotkeys stay off while the key is typed into a field or an overlay is open. */
export const pageKeysOff = (e: KeyboardEvent): boolean => e.isComposing || isTyping(e.target) || overlayOpen();

/** The tab an arrow key, Home or End moves to from the one at `at` (-1: none selected) of `count`; undefined for any other key. */
export const stepTab = (key: string, at: number, count: number): number | undefined =>
  ({ ArrowRight: (at + 1) % count, ArrowLeft: at > 0 ? at - 1 : count - 1, Home: 0, End: count - 1 })[key];

/**
 * Keeps a copy of the closed overlay on screen while its exit plays: the `out` clip when given, else its `[data-closing]`
 * CSS animation. The copy is inert and hidden from assistive tech; with no exit (reduced motion, still shots) it is dropped at once.
 */
export function useExitFade(ref: RefObject<HTMLElement | null>, out?: GameClip) {
  useLayoutEffect(() => {
    const el = ref.current;
    const host = el?.parentNode;
    return () => {
      // Copied now, while content a sibling portal puts in it (Sheet's body) is still there.
      const ghost = el?.cloneNode(true) as HTMLElement | undefined;
      // A StrictMode re-run keeps the node attached; only a real unmount detaches it before the microtask.
      queueMicrotask(() => {
        if (!el || !ghost || !host?.isConnected || el.isConnected) return;
        ghost.setAttribute('data-closing', '');
        ghost.setAttribute('aria-hidden', 'true');
        ghost.inert = true;
        for (const n of [ghost, ...ghost.querySelectorAll('[id]')]) n.removeAttribute('id');
        host.appendChild(ghost);
        if (out) {
          void runsEnd(startClip(out, ghost)).then(() => ghost.remove());
          return;
        }
        const name = getComputedStyle(ghost).animationName;
        if (!name || name === 'none') return ghost.remove();
        const drop = (e: Event) => e.target === ghost && ghost.remove();
        ghost.addEventListener('animationend', drop);
        ghost.addEventListener('animationcancel', drop);
        // A window that does not draw sends neither event until it draws again.
        setTimeout(() => ghost.remove(), EXIT_MAX_MS);
      });
    };
    // Mount-only: the node is the overlay root for its whole life.
  }, []);
}

/** Mounted after an open popup so `useExitFade` sees it from its first frame, while the control that owns it stays mounted closed. */
export function ExitFade({ of }: { of: RefObject<HTMLElement | null> }) {
  useExitFade(of);
  return null;
}
