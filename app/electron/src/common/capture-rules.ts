// The window and node rules every capture path shares: the activity recorder (activity.ts) and the screen context capture (screen-context.ts),
// and `readGate`, the one judgement of every read of a window's text.
import { type AttentionWindow, type BlacklistRules, hides, isBrowser } from './attention.ts';

/** `incognito` null is a browser window whose incognito state and URL host couldn't be read. */
export interface CaptureWindow { window: AttentionWindow; incognito: boolean | null; secureInput: boolean }

type BlockReason = 'blacklisted' | 'incognito' | 'browser_unknown' | 'secure_input';

/** The reason agentd would give for dropping this window's content, or null. A title rule that can't be checked
 *  because the title is unreadable blocks the window. */
export function captureBlockReason(w: CaptureWindow, rules: BlacklistRules, ownPids: readonly number[]): BlockReason | null {
  if (hides(rules, w.window, ownPids)) return 'blacklisted';
  if (rules.titles.length > 0 && w.window.title === null) return 'blacklisted';
  if (w.incognito === true && rules.incognito) return 'incognito';
  // Unknown means the URL host is unknown too, so the domain blacklist can't be checked either.
  if (w.incognito === null) return 'browser_unknown';
  if (w.secureInput) return 'secure_input';
  return null;
}

/** Who reads a window's text: `perception` (ax.window_text) and `timeline` (ax.window_tree) read in the background on
 *  their own; `control` (control.observe) reads for the guide and computer operation; `live` (stream.start) streams the
 *  front window's pictures to the live session. */
export type ReadPurpose = 'perception' | 'timeline' | 'control' | 'live';

/** What a read is judged by. A background read needs share_window_text and observation not paused. Control needs the
 *  screen_reading or computer_use plug-in, whose turning on is the consent, and agentd decides whether a pause holds it.
 *  The live stream runs only while the screen_live plug-in is on, its consent, and needs observation not paused. */
export type ReadState = {
  rules: BlacklistRules;
  ownPids: readonly number[];
  /** The screen is locked or asleep. */
  screenOff: boolean;
  /** config.json's redact_sensitive. */
  redact: boolean;
} & ({ purpose: 'perception' | 'timeline'; shareWindowText: boolean; paused: boolean } | { purpose: 'control'; readPlugin: boolean }
  | { purpose: 'live'; paused: boolean });

export type ReadRefusal = BlockReason | 'browser_driver_required' | 'window_text_off' | 'paused' | 'screen_off' | 'disabled';

/** Whether `w`'s text may be read for `s.purpose`: the refusal, null when it may, and whether the text read is
 *  redacted. The helpers leave password controls out of every read; `isSecureNode` drops what they missed. */
export function readGate(w: CaptureWindow, s: ReadState): { refusal: ReadRefusal | null; redact: boolean } {
  return { refusal: readRefusal(w, s), redact: s.redact };
}

function readRefusal(w: CaptureWindow, s: ReadState): ReadRefusal | null {
  if (s.purpose === 'control') {
    if (!s.readPlugin) return 'disabled';
    if (isBrowser(w.window.bundleId)) return 'browser_driver_required';
  } else if (s.purpose === 'live') {
    if (s.paused) return 'paused';
  } else {
    if (!s.shareWindowText) return 'window_text_off';
    if (s.paused) return 'paused';
  }
  if (s.screenOff) return 'screen_off';
  return captureBlockReason(w, s.rules, s.ownPids);
}

const PASSWORD_ROLES = new Set(['AXSecureTextField', 'IsPassword']);
const EDITABLE_ROLES = new Set(['AXTextField', 'AXTextArea', 'AXComboBox', 'Edit']);
const EDITABLE_SUBROLES = new Set(['AXSearchField']);
const SECURE_WORDS = ['secure', 'password', 'passcode', '密码', '口令'];

/** A password field by role/subrole, or an editable input control whose title or description names a secret. */
export function isSecureNode(role: string, subrole: string | null, title: string | null, description: string | null = null): boolean {
  if (PASSWORD_ROLES.has(role) || (subrole !== null && PASSWORD_ROLES.has(subrole))) return true;
  if (!EDITABLE_ROLES.has(role) && !(subrole !== null && EDITABLE_SUBROLES.has(subrole))) return false;
  const identity = [title ?? '', description ?? ''].join(' ').toLowerCase();
  return SECURE_WORDS.some((w) => identity.includes(w));
}
