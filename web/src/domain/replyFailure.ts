// Why her reply failed, whether sending the line again can help, and the one next step, for the chat page and the desktop bubble.
import errors from '../../../protocol/errors/errors.json' with { type: 'json' };
import type { FailureTable } from '../../../protocol/errors/errors.generated.ts';
import i18next from '../i18n';
import type { ErrorRecordRow } from '../bridge/logs';
import type { NavTarget } from '../shell/nav';
import { failureReason } from './adapt/runs';
import { codeText, failureEntry } from './errorText';
import { runtimeError } from './runtimeError';

/** A failure the manual's 模型连不上 covers: the error table fixes it in AI 引擎 settings or by testing the model. */
export const modelTrouble = (code: string | null | undefined): boolean =>
  !!failureEntry(code)?.actions.some((a) => a === 'open_kernel' || a === 'retest_model');

interface NextStep {
  readonly label: string;
  readonly to: NavTarget;
}

const CHANGE_MODEL: NextStep = { get label() { return i18next.t('domain:reply.changeModel'); }, to: { page: 'settings', group: 'kernel', item: 'chatModel' } };

/** Labels are getters, read in the display language. */
const NEXT: Readonly<Record<string, NextStep>> = {
  auth_expired: { get label() { return i18next.t('domain:reply.signIn'); }, to: { page: 'settings', group: 'kernel', item: 'kcur' } },
  native_login_required: { get label() { return i18next.t('domain:reply.signIn'); }, to: { page: 'settings', group: 'kernel', item: 'kcur' } },
  credentials_rejected: { get label() { return i18next.t('domain:reply.checkKey'); }, to: { page: 'settings', group: 'kernel', item: 'apikey' } },
  quota_exhausted: { get label() { return i18next.t('domain:reply.viewUsage'); }, to: { page: 'settings', group: 'kernel', item: 'capUsd' } },
  model_tools_unsupported: CHANGE_MODEL,
  model_unavailable: CHANGE_MODEL,
  access_denied: CHANGE_MODEL,
  context_too_long: CHANGE_MODEL,
  local_model_offline: { get label() { return i18next.t('domain:reply.testConnection'); }, to: { page: 'settings', group: 'kernel', item: 'mtest' } },
};

/** The one step that fixes a failure of `code`: its own, else the settings row its readiness code names, else the first place the error table leads to. */
export function nextOf(code: string | null | undefined): NextStep | undefined {
  if (!code) return undefined;
  if (NEXT[code]) return NEXT[code];
  const fix = runtimeError(code)?.fix;
  if (fix) return { label: fix.action, to: { page: 'settings', group: 'kernel', item: fix.row } };
  for (const id of failureEntry(code)?.actions ?? []) {
    const a = (errors as FailureTable).actions[id];
    if (a.kind === 'nav') return { label: i18next.t(`features:fix.actions.${id}`), to: a.target as NavTarget };
  }
  return undefined;
}

/** Whether sending a line that failed with `code` again can help: the error table says so, no table knows the code, or the
 *  engine was mended after it. `failedAt` epoch ms; `mendedAt` the runtime entry's `mended_at`, epoch s. */
export function canRetry(code: string | null | undefined, failedAt: number, mendedAt: number | null | undefined): boolean {
  const row = failureEntry(code);
  return (row ? row.retry === true : !nextOf(code)) || (mendedAt ?? 0) * 1000 > failedAt;
}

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
