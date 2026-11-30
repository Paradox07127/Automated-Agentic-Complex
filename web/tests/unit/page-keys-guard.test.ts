// Page hotkeys stay off while typing in a field or while an overlay is open: one check (ui/overlay.ts), no page-own copy.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isTyping, overlayOpen, pageKeysOff } from '../../src/ui';

const SRC = resolve(__dirname, '../../src');
const SHARED = 'ui/overlay.ts';
/** Overlay queries that guard no key. */
const NOT_KEYS: Readonly<Record<string, string>> = {
  'features/character/usePreview.ts': 'whether an overlay covers her preview, by geometry',
};
const OWN_CHECK = [
  /\bcontenteditable\b/,
  /isContentEditable/,
  /INPUT\|TEXTAREA/,
  /['"`]input,\s*textarea/,
  /(?:querySelector(?:All)?|closest)\([^)]*(?:role="(?:dialog|alertdialog|menu)"|aria-modal)/,
];

const ownChecks = (text: string): number[] =>
  text.split('\n').flatMap((line, i) => (OWN_CHECK.some((re) => re.test(line)) ? [i + 1] : []));

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    if (d.isDirectory()) return sources(p);
    return /\.tsx?$/.test(d.name) ? [p] : [];
  });
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('page hotkey guard', () => {
  it('spots each form a page-own field or overlay check took', () => {
    for (const line of [
      "const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable=\"false\"])';",
      'const editable = (el) => el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));',
      "if (document.querySelector('[role=\"dialog\"], [aria-modal=\"true\"], [role=\"menu\"]')) return;",
      "if (el?.closest('input, textarea, select, [role=\"alertdialog\"]')) return;",
      "if (e.defaultPrevented || document.querySelector('[aria-modal=\"true\"]')) return;",
    ])
      expect(ownChecks(line), line).toEqual([1]);
  });

  it('is written once: no page or shell module checks fields or overlays itself', () => {
    const hits = sources(SRC).flatMap((file) => {
      const rel = relative(SRC, file).split('\\').join('/');
      if (rel === SHARED || rel in NOT_KEYS) return [];
      return ownChecks(readFileSync(file, 'utf8')).map((n) => `${rel}:${n}`);
    });
    expect(hits).toEqual([]);
  });

  it('reads a field, an editable node and an open overlay', () => {
    document.body.innerHTML = '<input id="f"><div contenteditable="true"><b id="c">x</b></div><div contenteditable="false"><b id="n">x</b></div><button id="b"></button>';
    const at = (id: string) => document.getElementById(id);
    expect([at('f'), at('c'), at('n'), at('b'), null].map(isTyping)).toEqual([true, true, false, false, false]);
    expect(overlayOpen()).toBe(false);
    expect(pageKeysOff(new KeyboardEvent('keydown'))).toBe(false);
    for (const overlay of ['<div role="dialog"></div>', '<div role="alertdialog"></div>', '<div aria-modal="true"></div>', '<div role="menu"></div>', '<div role="listbox" data-overlay=""></div>']) {
      document.body.innerHTML = overlay;
      expect(overlayOpen(), overlay).toBe(true);
    }
    document.body.innerHTML = '<div role="listbox"></div>';
    expect(overlayOpen()).toBe(false);
  });

  it('does not count the copy a closed overlay leaves while its exit plays', () => {
    document.body.innerHTML = '<div data-closing="" aria-hidden="true" inert=""><div role="dialog" aria-modal="true"></div></div>';
    expect(overlayOpen()).toBe(false);
  });
});
