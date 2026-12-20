// The tour engine's DOM-free parts and its anchor lookup: which step shows next, where the card goes, the key names in the text.
import { hotkeyText, keyText } from '../bridge/platformText';
import { clamp } from '../../../protocol/ui-bridge/values.mts';
import i18next from '../i18n';
import type { GuideStep, GuideTour } from './tours';

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The box a target is framed by: its own, or with `data-guide-fit` (a layer as large as the page) the box round its children. */
export function boxOf(el: Element): Box {
  const rects = el.hasAttribute('data-guide-fit')
    ? [...el.children].map((c) => c.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0)
    : [el.getBoundingClientRect()];
  if (rects.length === 0) return { left: 0, top: 0, width: 0, height: 0 };
  const left = Math.min(...rects.map((r) => r.left));
  const top = Math.min(...rects.map((r) => r.top));
  return { left, top, width: Math.max(...rects.map((r) => r.right)) - left, height: Math.max(...rects.map((r) => r.bottom)) - top };
}

function shownOf(sel: string): HTMLElement | null {
  for (const el of document.querySelectorAll<HTMLElement>(sel)) {
    if (el.closest('[data-page-exit]')) continue;
    const b = boxOf(el);
    if (b.width > 0 && b.height > 0) return el;
  }
  return null;
}

/** The page's `[data-guide]` element, or for `set-<row id>` the settings row, on screen; the leaving page's copy does not count. */
export function anchorOf(id: string): HTMLElement | null {
  return shownOf(`[data-guide="${CSS.escape(id)}"]`) ?? (id.startsWith('set-') ? shownOf(`[data-nav-target="${CSS.escape(id)}"]`) : null);
}

/** Whether the step can show now: it has no target, or its target is on screen. */
export const stepShown = (step: GuideStep): boolean => step.target == null || anchorOf(step.target) != null;

/**
 * The step to show at or after `from`, or -1 when the tour is over. A weak tour passes over a step whose target is missing;
 * a strong one passes over it only to a later step whose target is shown (an empty library has the import button alone).
 */
export function nextStep(tour: GuideTour, from: number): number {
  for (let i = from; i < tour.steps.length; i += 1) {
    const step = tour.steps[i]!;
    if (stepShown(step) && (tour.kind === 'weak' || i === from || step.target != null)) return i;
  }
  return -1;
}

/** How many steps after `index` a weak tour will still show: those whose targets are on screen now. */
export const shownAfter = (tour: GuideTour, index: number): number => tour.steps.slice(index + 1).filter(stepShown).length;

/**
 * A tour opens once its first targeted step's target is on screen, so a page still loading does not lose its opening steps;
 * later steps whose targets are missing are passed over. A tour without targets always can.
 */
export function canOpen(tour: GuideTour): boolean {
  if (tour.kind === 'strong') return nextStep(tour, 0) >= 0;
  const first = tour.steps.find((s) => s.target != null);
  return first == null || stepShown(first);
}

const FIXED_KEYS: Readonly<Record<string, string>> = {
  hk_cmdk: '⌘K',
  hk_new: '⌘N',
  hk_find: '⌘F',
  hk_page_home: '⌘0',
  hk_page_overview: '⌘1',
  hk_page_chat: '⌘2',
  hk_page_memory: '⌘3',
  hk_page_character: '⌘4',
  hk_page_tasks: '⌘5',
  hk_page_features: '⌘6',
  hk_page_settings: '⌘,',
};

/** `{key:<setting id>}` as the key saved for that setting (or fixed window shortcut), written as the 快捷键 page writes it. */
export function fillKeys(text: string, saved: Readonly<Record<string, unknown>>): string {
  return text.replace(/\{key:([\w.]+)\}/g, (_, id: string) => {
    const combo = saved[id];
    if (typeof combo === 'string' && combo !== '') return hotkeyText(combo);
    const fixed = FIXED_KEYS[id];
    if (fixed) return keyText(fixed);
    return i18next.t('guide:key');
  });
}

/** Room kept between the card and the window's edge, and between the card and its target. */
export const EDGE = 12;
export const GAP = 14;

export type Side = 'right' | 'left' | 'below' | 'above';

export interface Placement {
  left: number;
  top: number;
  side: Side;
  /** The arrow's offset along the card's edge that faces the target. */
  arrow: number;
}

/**
 * A tip card beside `target`: on its right when it fits, else on its left, else below or above, whichever has more room;
 * always inside the `view`.
 */
export function placeTip(target: Box, card: { width: number; height: number }, view: { width: number; height: number }): Placement {
  const right = target.left + target.width + GAP;
  const left = target.left - GAP - card.width;
  const midY = target.top + target.height / 2;
  const midX = target.left + target.width / 2;
  const side: Side =
    right + card.width <= view.width - EDGE ? 'right'
      : left >= EDGE ? 'left'
        : view.height - (target.top + target.height) >= target.top ? 'below' : 'above';
  if (side === 'right' || side === 'left') {
    const top = clamp(midY - card.height / 2, EDGE, view.height - EDGE - card.height);
    return { side, left: side === 'right' ? right : left, top, arrow: clamp(midY - top, 12, card.height - 12) };
  }
  const x = clamp(midX - card.width / 2, EDGE, view.width - EDGE - card.width);
  const y = side === 'below' ? target.top + target.height + GAP : target.top - GAP - card.height;
  return { side, left: x, top: clamp(y, EDGE, view.height - EDGE - card.height), arrow: clamp(midX - x, 12, card.width - 12) };
}

/** The character's box sits at the lower left; over a target there it moves to the upper left. */
export function placeHer(target: Box | null, card: { width: number; height: number }, view: { width: number; height: number }): { left: number; top: number } {
  const low = { left: EDGE * 2, top: view.height - EDGE * 2 - card.height };
  if (!target) return low;
  const over = target.left < low.left + card.width && target.left + target.width > low.left && target.top + target.height > low.top;
  return over ? { left: low.left, top: Math.max(EDGE, Math.min(target.top - GAP - card.height, EDGE * 6)) } : low;
}
