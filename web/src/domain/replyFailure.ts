// Why her reply failed and the one next step it offers, for the chat page and the desktop bubble.
import i18next from '../i18n';
import type { ErrorRecordRow } from '../bridge/logs';
import type { NavTarget } from '../shell/nav';
import { failureReason } from './adapt/runs';
import { codeText, failureEntry } from './errorText';

/** A failure the manual's 模型连不上 covers: the error table fixes it in AI 引擎 settings or by testing the model. */
export const modelTrouble = (code: string | null | undefined): boolean =>
  !!failureEntry(code)?.actions.some((a) => a === 'open_kernel' || a === 'retest_model');

/** The one next step a failed reply offers for its code; labels are read in the display language. */
export const NEXT: Readonly<Record<string, { readonly label: string; readonly to: NavTarget }>> = {
  auth_expired: { get label() { return i18next.t('domain:reply.signIn'); }, to: { page: 'settings', group: 'kernel', item: 'kcur' } },
  native_login_required: { get label() { return i18next.t('domain:reply.signIn'); }, to: { page: 'settings', group: 'kernel', item: 'kcur' } },
  credentials_rejected: { get label() { return i18next.t('domain:reply.checkKey'); }, to: { page: 'settings', group: 'kernel', item: 'apikey' } },
  quota_exhausted: { get label() { return i18next.t('domain:reply.viewUsage'); }, to: { page: 'settings', group: 'kernel', item: 'capUsd' } },
  model_tools_unsupported: { get label() { return i18next.t('domain:reply.changeModel'); }, to: { page: 'settings', group: 'kernel', item: 'chatModel' } },
  local_model_offline: { get label() { return i18next.t('domain:reply.testConnection'); }, to: { page: 'settings', group: 'kernel', item: 'mtest' } },
};

/** Why a reply failed (failureReason over its run's failure and its line's error; with no sentence, the one its stored
 *  turn shows); detail is the model service's own text for it, untranslated. */
export function failedOf(r: { failure?: { code: string | null; public_message: string | null; detail?: string | null } | undefined; error: string | null; detail?: string | null }): { reason: string; code: string | null; detail: string | null } {
  return { ...failureReason(r.failure, r.error, i18next.t('chat:turn.failedUnknown')), detail: r.failure?.detail ?? r.detail ?? null };
}

/** Why a stored reply failed, read from agentd's error log record of its turn (the newest one); null when the log
 *  has none or its code has no sentence. Speech failures are skipped: her speech of a failed reply can fail after it. */
export function storedFailure(records: readonly ErrorRecordRow[], turnId: string): { reason: string; code: string; detail: string | null } | null {
  const r = records.reduce<ErrorRecordRow | null>((found, x) => (x.turn_id === turnId && x.code !== 'speech_failed' && (!found || x.at > found.at) ? x : found), null);
  const reason = r && codeText(r.code);
  return r && reason ? { reason, code: r.code, detail: r.detail } : null;
}
