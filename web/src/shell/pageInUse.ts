import { getBridge } from '../bridge';
import { overlayOpen } from '../ui';

declare global {
  interface Window {
    /** Whether the page has something it would lose with its window: the shell asks before it releases the closed main window. */
    pageInUse?: () => Promise<boolean>;
  }
}

const reasons: Array<() => boolean> = [];
/** `held()` is true while a store of the page has something that would go with it. */
export const keepsPage = (held: () => boolean) => void reasons.push(held);

const NOT_TEXT = new Set(['checkbox', 'radio', 'range']);

export function watchPageInUse(): void {
  document.addEventListener('input', ({ target: t }) => {
    if (t instanceof HTMLTextAreaElement || (t instanceof HTMLInputElement && !NOT_TEXT.has(t.type) && !t.closest('[data-stub="SearchField"]'))) t.dataset.typed = '';
  });
  window.pageInUse = async () => reasons.some((held) => held()) || overlayOpen() || document.querySelector('[data-unsaved]') !== null
    || [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-typed]')].some((el) => el.value !== '')
    || (await getBridge().character.importState()).running;
}
