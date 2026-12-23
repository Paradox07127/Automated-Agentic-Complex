// Key text as the pages and the shell both write it: the macOS glyphs are the source, Windows gets its own words.
import type { ShellPlatform } from './shell.mts';

const WORDS: Readonly<Record<string, string>> = { '⌃': 'Ctrl', '⌥': 'Alt', '⇧': 'Shift' };

/** `text` with its key glyphs in Windows's words, ⌘ as `command`. */
export const windowsKeys = (text: string, command: 'Ctrl' | 'Win'): string =>
  // A word joins the key after it with +, not the text after a glyph (`右⌥`, `⌃、⌥`).
  text.replace(/[⌘⌃⌥⇧]/g, (glyph, at: number) => (WORDS[glyph] ?? command) + (/^[^\s、，。）)]/.test(text.slice(at + 1)) ? '+' : ''));

/** A global hot key's caps as the user reads them: `⌃⌥L` or `右⌥` on macOS, `Ctrl+Alt+L` or `右Alt` on Windows, where ⌘ is the Windows key; `right`: the display language's word. */
export const hotkeyLabel = (caps: string, platform: ShellPlatform, right: string): string =>
  (platform === 'windows' ? windowsKeys(caps, 'Win') : caps).replace('右', right);
