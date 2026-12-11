// Why her reply failed and the one next step it offers, for the chat page and the desktop bubble.
import i18next from '../i18n';
import type { NavTarget } from '../shell/nav';
import { codeText } from './errorText';

/** The one next step a failed reply offers for its code; labels are read in the display language. */
export const NEXT: Readonly<Record<string, { readonly label: string; readonly to: NavTarget }>> = {
  auth_expired: { get label() { return i18next.t('domain:reply.signIn'); }, to: { page: 'settings', group: 'kernel', item: 'kcur' } },
  native_login_required: { get label() { return i18next.t('domain:reply.signIn'); }, to: { page: 'settings', group: 'kernel', item: 'kcur' } },
  quota_exhausted: { get label() { return i18next.t('domain:reply.viewUsage'); }, to: { page: 'settings', group: 'kernel', item: 'capUsd' } },
};

/** Why a reply failed: the sentence for its run's or its line's code, else agentd's public_message. */
export function failedOf(r: { failure?: { code: string | null; public_message: string | null } | undefined; error: string | null }): { reason: string; code: string | null } {
  const code = [r.failure?.code, r.error].find((c) => codeText(c)) ?? null;
  return { reason: codeText(code) ?? r.failure?.public_message ?? i18next.t('domain:reply.noReply'), code };
}
