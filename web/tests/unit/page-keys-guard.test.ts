// Page hotkeys stay off while typing in a field or while an overlay is open: one check (ui/overlay.ts), no page-own copy.
import { afterEach, describe, expect, it } from 'vitest';
import { isTyping, overlayOpen, pageKeysOff } from '../../src/ui';

afterEach(() => {
  document.body.innerHTML = '';
});

describe('page hotkey guard', () => {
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
