// Key text as the pages and the shell both write it: macOS shows glyphs, Windows its own words.
import type { ShellPlatform } from './shell.mts';

const WORDS: Readonly<Record<string, string>> = { '⌃': 'Ctrl', '⌥': 'Alt', '⇧': 'Shift' };

/** `text` with its key glyphs in Windows's words, ⌘ as `command`. */
export const windowsKeys = (text: string, command: 'Ctrl' | 'Win'): string =>
  // A word joins the key after it with +, not the text after a glyph (`右⌥`, `⌃、⌥`).
  text.replace(/[⌘⌃⌥⇧]/g, (glyph, at: number) => (WORDS[glyph] ?? command) + (/^[^\s、，。）)]/.test(text.slice(at + 1)) ? '+' : ''));

/** A global hot key's config.json name (`control+option+l`, `right_option`) as the user reads it: `⌃⌥L` or `右⌥` on macOS, `Ctrl+Alt+L` or `右Alt` on Windows, where ⌘ is the Windows key; `right`: the display language's word. */
export function hotkeyLabel(name: string, platform: ShellPlatform, right: string): string {
  const caps: Readonly<Record<string, string>> = { control: '⌃', option: '⌥', shift: '⇧', command: '⌘', space: 'Space', right };
  const text = name.split(/[+_]/).map((part) => caps[part] ?? part.toUpperCase()).join('');
  return platform === 'windows' ? windowsKeys(text, 'Win') : text;
}
