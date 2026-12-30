// Key names and key text as the pages and the shell both read and write them: macOS shows glyphs, Windows its own words.
import type { ShellPlatform } from './shell.mts';

const WORDS: Readonly<Record<string, string>> = { '⌃': 'Ctrl', '⌥': 'Alt', '⇧': 'Shift' };

/** `text` with its key glyphs in Windows's words, ⌘ as `command`. */
export const windowsKeys = (text: string, command: 'Ctrl' | 'Win'): string =>
  // A word joins the key after it with +, not the text after a glyph (`右⌥`, `⌃、⌥`).
  text.replace(/[⌘⌃⌥⇧]/g, (glyph, at: number) => (WORDS[glyph] ?? command) + (/^[^\s、，。）)]/.test(text.slice(at + 1)) ? '+' : ''));

/** The keys only a main-window hot key takes, by the `code` of a key event in lower case, with what the user reads. */
export const PAGE_KEYS: Readonly<Record<string, string>> = {
  comma: ',', period: '.', bracketleft: '[', bracketright: ']', minus: '-', equal: '=', semicolon: ';', quote: '\'', slash: '/', backslash: '\\', backquote: '`',
  arrowleft: '←', arrowright: '→', home: 'Home', end: 'End', pageup: 'PgUp', pagedown: 'PgDn',
};

/** A hot key's config.json name (`control+option+l`, `right_option`) as the user reads it: `⌃⌥L` or `右⌥` on macOS, `Ctrl+Alt+L` or `右Alt` on Windows, where ⌘ is the Windows key; `right`: the display language's word. */
export function hotkeyLabel(name: string, platform: ShellPlatform, right: string): string {
  const caps: Readonly<Record<string, string>> = { control: '⌃', option: '⌥', shift: '⇧', command: '⌘', space: 'Space', right, ...PAGE_KEYS };
  const text = name.split(/[+_]/).map((part) => caps[part] ?? part.toUpperCase()).join('');
  return platform === 'windows' ? windowsKeys(text, 'Win') : text;
}

export interface KeyPress { key: string; code: string; control: boolean; alt: boolean; shift: boolean; meta: boolean }

/** The config.json name of a key press, whether or not a hot key may have it. A letter is the one the keyboard's layout types; ⌥ and an input method hide it, and then its place on the keyboard names it. */
export function pressName(e: KeyPress): string {
  // A virtual keyboard can send a key without a place.
  const code = e.code || (e.key === ' ' ? 'Space' : Object.keys(PAGE_KEYS).find((k) => PAGE_KEYS[k] === e.key) ?? e.key);
  const key = /^[a-z]$/i.test(e.key) ? e.key.toLowerCase() : code.replace(/^(Key|Digit)/, '').toLowerCase();
  return [...([[e.control, 'control'], [e.alt, 'option'], [e.shift, 'shift'], [e.meta, 'command']] as const).filter(([down]) => down).map(([, name]) => name), key].join('+');
}
