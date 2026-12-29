import helper from '../../../../protocol/C12-platform-helper/ops.json' with { type: 'json' };
import { type AttentionWindow, type BlacklistRules, hides, listed } from './attention.ts';

/** `incognito` null is a browser window whose private status couldn't be read. Its site may still be known. */
export interface CaptureWindow { window: AttentionWindow; incognito: boolean | null; secureInput: boolean }

type BlockReason = 'blacklisted' | 'incognito' | 'browser_unknown' | 'secure_input';

/** The reason agentd would give for dropping this window's content, or null. A title rule that can't be checked
 *  because the title is unreadable blocks the window. */
export function captureBlockReason(w: CaptureWindow, rules: BlacklistRules, ownPids: readonly number[]): BlockReason | null {
  if (hides(rules, w.window, ownPids)) return 'blacklisted';
  if (rules.titles.length > 0 && w.window.title === null) return 'blacklisted';
  if (w.incognito === true) return 'incognito';
  // Background reads need a known private status even when the site is known.
  if (w.incognito === null) return 'browser_unknown';
  if (w.secureInput) return 'secure_input';
  return null;
}

/** What a read is judged by. Its `purpose` is who reads a window's text: `perception` (ax.window_text) and `timeline`
 *  (ax.window_tree) read in the background on their own; `control` (control.observe) reads for the guide and computer
 *  operation; `live` shows a window in the pictures of a collaboration. A background read needs share_screen_text and
 *  observation not paused. Control needs the screen_reading or computer_use plug-in, whose turning on is the consent, and
 *  agentd decides whether a pause holds it. A collaboration runs only while the screen_live plug-in is on, its consent, and
 *  she is not hidden; its `rules` are the user's own entries (parseUserEntries), and it shows every other window. */
export type ReadState = {
  rules: BlacklistRules;
  ownPids: readonly number[];
  /** The screen is locked or asleep. */
  screenOff: boolean;
} & ({ purpose: 'perception' | 'timeline'; shareWindowText: boolean; paused: boolean } | { purpose: 'control'; readPlugin: boolean }
  | { purpose: 'live'; paused: boolean });

export type ReadRefusal = BlockReason | 'window_text_off' | 'paused' | 'screen_off' | 'disabled';

/** Whether `w`'s text may be read for `s.purpose`: the refusal, null when it may. The helpers leave password controls out of every read; `isSecureNode` drops what they missed. */
export function readGate(w: CaptureWindow, s: ReadState): ReadRefusal | null {
  if (s.purpose === 'live') {
    const { pid } = w.window;
    return s.paused ? 'paused' : s.screenOff ? 'screen_off' : pid !== null && s.ownPids.includes(pid) || listed(s.rules, w.window) ? 'blacklisted' : null;
  }
  let refusal: ReadRefusal | null;
  if (s.purpose === 'control') refusal = s.readPlugin ? null : 'disabled';
  else refusal = !s.shareWindowText ? 'window_text_off' : s.paused ? 'paused' : null;
  // For an explicit request, an unknown private status is allowed only when we can check the site against the exclusions.
  const asked = s.purpose === 'control' && w.incognito === null && w.window.urlHost !== null;
  return refusal ?? (s.screenOff ? 'screen_off' : captureBlockReason(asked ? { ...w, incognito: false } : w, s.rules, s.ownPids));
}

const { substrings, words } = helper.secure_keywords;
const secureName = (s: string) => substrings.some((part) => s.includes(part));
const EDITABLE_ROLES = new Set(['AXTextField', 'AXTextArea', 'AXComboBox', 'Edit']);

/** A password field by role/subrole, or an editable input control whose title or description names a secret. */
export function isSecureNode(role: string, subrole: string | null, title: string | null, description: string | null = null): boolean {
  if (secureName(`${role} ${subrole ?? ''}`.toLowerCase())) return true;
  if (!EDITABLE_ROLES.has(role) && subrole !== 'AXSearchField') return false;
  const identity = `${title ?? ''} ${description ?? ''}`.toLowerCase();
  return secureName(identity) || identity.split(/[^a-z0-9]+/).some((word) => words.includes(word));
}
