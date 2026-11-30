// The window and node rules every capture path shares: the activity recorder (activity.ts) and the screen context capture (screen-context.ts).
import { type AttentionWindow, type BlacklistRules, hides } from './attention.ts';

/** `incognito` null is a browser window whose incognito state and URL host couldn't be read. */
export interface CaptureWindow { window: AttentionWindow; incognito: boolean | null; secureInput: boolean }

export type BlockReason = 'blacklisted' | 'incognito' | 'browser_unknown' | 'secure_input';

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
