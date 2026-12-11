import type { Locator, Page } from '@playwright/test';

/** Writes the screenshot only under EF_SHOTS=1: nothing compares these files, they are for looking at by hand. */
export async function saveShot(target: Page | Locator, options: { path: string; omitBackground?: boolean }): Promise<void> {
  if (process.env.EF_SHOTS === '1') await target.screenshot(options);
}

export function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  return errors;
}

// Style rules: visible Chinese text >= 12px; other text >= 11px, or >= 9px for decorative English inside aria-hidden;
// drop shadows only on controls, popups and marked depth frames, cast down and right with no edge above;
// yellow fill counts primary buttons only, <= 1 per view and <= 1 per card marked data-primary-each.

/** Popups: the only places a blurred inset shadow may sit. */
const POPUP = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [role="tooltip"], [data-overlay]';
/** Elements that may cast a shadow: controls, popups, desktop glass, stack cards and frames marked `data-depth`. */
const CASTS = `button, [role="tab"], [role="switch"], [role="slider"], ${POPUP}, [data-glass], [data-card-id], [data-depth]`;

export async function settle(page: Page) {
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a.playState === 'running' && a.effect?.getComputedTiming().iterations !== Infinity)
        .map((a) => a.finished.catch(() => undefined)),
    ),
  );
}

/** Rule hits on the current view, one line each; `perView` adds the primary-button count, `faded` the text opacity rule. */
export function audit(page: Page, perView = true, faded = false): Promise<string[]> {
  return page.evaluate(([castSel, popupSel, perView, faded]) => {
    const hits: string[] = [];
    const seen = (el: Element) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 1 || r.height <= 1) return false;
      return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    };
    const name = (el: Element) => {
      const cls = typeof el.className === 'string' ? el.className.split(' ')[0] ?? '' : '';
      return `${el.tagName.toLowerCase()}${cls ? `.${cls}` : ''} "${(el.textContent ?? '').trim().slice(0, 24)}"`;
    };

    // Product of `opacity` up the tree; null where fading is allowed: decoration, disabled controls, a fade still running.
    const opacity = (el: Element) => {
      if (el.closest('[aria-hidden="true"], :disabled, [aria-disabled="true"]')) return null;
      let o = 1;
      for (let e: Element | null = el; e; e = e.parentElement) {
        if (e.getAnimations().some((a) => a.playState === 'running' && a.effect?.getComputedTiming().iterations !== Infinity)) return null;
        o *= parseFloat(getComputedStyle(e).opacity);
      }
      return o;
    };

    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const text = n.textContent?.trim() ?? '';
      const el = n.parentElement;
      if (!text || !el || el.closest('script, style, noscript') || !seen(el)) continue;
      const box = document.createRange();
      box.selectNodeContents(n);
      const r = box.getBoundingClientRect();
      if (r.width <= 1 || r.height <= 1) continue;
      const size = parseFloat(getComputedStyle(el).fontSize);
      const min = /[㐀-䶿一-鿿]/.test(text) ? 12 : el.closest('[aria-hidden="true"]') ? 9 : 11;
      if (size < min) hits.push(`font ${size}px < ${min}: ${name(el)} "${text.slice(0, 24)}"`);
      const o = faded ? opacity(el) : null;
      if (o != null && o < 0.9) hits.push(`opacity ${o.toFixed(2)} < 0.9: ${name(el)} "${text.slice(0, 24)}"`);
    }

    // The game lights its controls from above left: a shadow falls down and right, never as a ring all round.
    for (const el of document.body.querySelectorAll('*')) {
      if (!seen(el)) continue;
      // Parts inside a control (a switch thumb, a key face, a segmented control's knob) shade with it.
      const casts = el.matches(castSel) || !!el.parentElement?.closest('button, [role="tab"], [role="switch"], [role="slider"], [role="radiogroup"]');
      const inPopup = !!el.closest(popupSel);
      for (const pseudo of ['', '::before', '::after']) {
        const s = getComputedStyle(el, pseudo || null);
        if (s.boxShadow === 'none' || (pseudo && s.content === 'none')) continue;
        const bad = s.boxShadow.split(/,(?![^(]*\))/).filter((l) => {
          // Transparent layers draw nothing; unblurred rings and inset edges are strokes, not shadows.
          if (/rgba\([^)]*,\s*0\)|\/\s*0\)/.test(l)) return false;
          const [x = 0, y = 0, blur = 0, spread = 0] = l.replace(/(rgba?|color)\([^)]*\)/, '').match(/-?[\d.]+(?=px)/g)?.map(Number) ?? [];
          const inset = /inset/.test(l);
          if (blur === 0 && (inset || (x === 0 && y === 0))) return false;
          if (inset) return !inPopup;
          return !casts || x < 0 || y <= 0 || blur + spread - y > 2;
        });
        if (bad.length > 0) hits.push(`box-shadow${pseudo} ${bad.join(',')}: ${name(el)}`);
      }
    }

    if (!perView) return hits;
    // An open dialog or sheet is the view; the page behind its scrim does not count.
    // Selected nav blocks and tabs are not counted: only yellow primary buttons are.
    const modals = document.querySelectorAll('[aria-modal="true"]');
    const view = modals.length > 0 ? modals[modals.length - 1]! : document.body;
    // A repeated decision card marked `data-primary-each` has its own primary; the rest of the view still has at most one.
    const primary = [...view.querySelectorAll('[data-stub="Btn"][data-variant="primary"]')].filter(seen);
    const groups = new Map<Element | null, Element[]>();
    for (const b of primary) {
      const scope = b.closest('[data-primary-each]');
      groups.set(scope, [...(groups.get(scope) ?? []), b]);
    }
    for (const g of groups.values()) if (g.length > 1) hits.push(`primary x${g.length}: ${g.map(name).join(' / ')}`);
    return hits;
  }, [CASTS, POPUP, perView, faded] as const);
}
