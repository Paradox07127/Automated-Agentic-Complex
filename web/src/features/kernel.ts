import { type RuntimeInfo } from '../domain';

/** Index of the first missing step (installed, usable entry, signed in), or -1 when the kernel is ready. A backend without login
 *  (authenticated null) never breaks there. */
export function kernelBreak(r: RuntimeInfo): number {
  // agentd says itself what an ACP agent lacks.
  if (r.id === 'acp') return -1;
  // Pi ships with the app and has no CLI path.
  const installed = r.id === 'pi' ? r.available === true : !!r.path;
  return [installed, r.entry_supported && r.available !== false, r.authenticated !== false].indexOf(false);
}

/** The fix for a broken chain: the login command when it stops at sign-in and agentd has one, else the reason key; null when ready or not looked for yet. */
export function kernelFix(r: RuntimeInfo): { cmd: string | null; reason: 'notInstalled' | 'noEntry' | 'noLoginCommand' } | null {
  const bi = kernelBreak(r);
  if (bi < 0 || r.pending) return null;
  return { cmd: bi === 2 ? (r.login_command ?? null) : null, reason: bi === 2 ? 'noLoginCommand' : bi === 0 ? 'notInstalled' : 'noEntry' };
}
