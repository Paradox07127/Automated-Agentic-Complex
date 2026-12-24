// agentd and bridge error codes as one sentence for the user; a code no table has words for gets neutral words, never the code.
import errors from '../../../protocol/errors/errors.json' with { type: 'json' };
import type { FailureComponent, FailureEntry, FailureSeverity, FailureTable } from '../../../protocol/errors/errors.generated.ts';
import i18next, { tKey } from '../i18n';

/** A failure as every layer passes it (protocol/errors/README.md): `code` from the shared table, `detail` the raw cause. */
export interface Failure {
  code: string;
  detail?: string | undefined;
}

const FAILURES: ReadonlyMap<string, FailureEntry> = new Map((errors as FailureTable).errors.map((e) => [e.code, e]));

/** Rows whose code ends in `_`: each stands for every code that starts with it (`cli_exit_` for `cli_exit_<n>`). */
const PREFIX_ROWS: readonly FailureEntry[] = (errors as FailureTable).errors.filter((e) => e.code.endsWith('_'));

/** The shared table's row for `code`, or the prefix row it starts with; null for a code it lacks. */
export const failureEntry = (code: string | null | undefined): FailureEntry | null =>
  code ? (FAILURES.get(code) ?? PREFIX_ROWS.find((e) => code.startsWith(e.code)) ?? null) : null;

/** What the user reads for a failure: the table's reason and next step; for a code it lacks, neutral words naming `component`
 *  (or `failed`'s detail, the shell's finished sentence). `code` is set only for a code the table lacks, for raw details; `logs`
 *  when the log can tell more. */
export function failureWords(f: Failure, component?: FailureComponent): { reason: string; next: string; severity: FailureSeverity; code: string | null; logs: boolean } {
  const entry = failureEntry(f.code);
  if (entry) {
    return {
      reason: i18next.t(`errors:${entry.code}.reason`),
      next: i18next.t(`errors:${entry.code}.next`),
      severity: entry.severity,
      code: null,
      logs: entry.actions.includes('reveal_logs'),
    };
  }
  if (f.code === 'failed' && f.detail) return { reason: f.detail, next: '', severity: 'error', code: null, logs: false };
  const reason = i18next.t(`domain:errorText.unfinished.${component ?? 'any'}`);
  return { reason, next: i18next.t('domain:errorText.checkLogDetails'), severity: 'error', code: f.code || null, logs: true };
}

function line(reason: string, next: string): string {
  return next ? i18next.t('domain:errorText.line.reasonNext', { reason, next }) : reason;
}

/** A failure as one line, for a toast or a status line: reason and next step; the code stays out of it. */
export function failureLine(f: Failure, component?: FailureComponent): string {
  const w = failureWords(f, component);
  return line(w.reason, w.next);
}

/** `<code>: <detail>`, as character_tool and the renderer's `error:` line write it, or a bare code; other text is all detail. */
export function parseFailure(text: string | null | undefined): Failure {
  const s = (text ?? '').trim();
  const at = s.indexOf(':');
  const code = at < 0 ? s : s.slice(0, at).trim();
  const detail = at < 0 ? '' : s.slice(at + 1).trim();
  if (/^[a-z0-9_]+$/.test(code)) return { code, ...(detail ? { detail } : {}) };
  return { code: '', ...(s ? { detail: s } : {}) };
}

/** The `{code, detail}` a rejected bridge op carries; null for a field that is missing or not a string. */
export function bridgeFailure(e: unknown): { code: string | null; detail: string | null } {
  const err = e as { code?: unknown; detail?: unknown } | null | undefined;
  return {
    code: typeof err?.code === 'string' ? err.code : null,
    detail: typeof err?.detail === 'string' ? err.detail : null,
  };
}

/** A rejected bridge op in words. The shell's own `busy` has no sentence here: the table words agentd's. */
export function shellReason(e: unknown): string {
  const { text, code } = explain(e, { busy: i18next.t('domain:errorText.unknown') });
  if (code) console.warn('shell op failed', e);
  return text;
}

/** 409 codes meaning someone else changed the row first; reload and say conflictText. agentd's other 409 codes are refusals. */
const CONFLICT_CODES: ReadonlySet<string> = new Set([
  'generation_mismatch',
  'already_decided',
  'expired',
  'cancelled',
  'abandoned',
  'interaction_version_changed',
  'delivery_revoked',
  'version_conflict',
  'run_changed',
  'run_finished',
  'character_changed',
  'revision_conflict',
  'cascade_changed',
  'continuation_changed',
  'stale_line',
  'stale_generation',
  'interaction_cancelled',
  'interaction_character_changed',
]);

/** Someone else changed what the call wrote: an agentd error with a CONFLICT_CODES code, whatever its status. By name: bridge/agentd.ts imports the domain. */
export const isConflict = (e: unknown): boolean => e instanceof Error && e.name === 'AgentdCallError' && CONFLICT_CODES.has((e as Error & { code: string }).code);

const conflictText = (): string => i18next.t('domain:errorText.conflict');

/** The Shell verified a visible character catalog change whose directory sync failed. */
export const CATALOG_SYNC_UNCONFIRMED = 'catalog_sync_unconfirmed';
export const catalogSyncWarning = (): string => i18next.t('domain:errorText.catalogSyncWarning');

/** The sentence for a known code (protocol/i18n domain `errorText.code`, then the shared failure table); null for any other. */
export function codeText(code: string | null | undefined): string | null {
  if (!code) return null;
  const key = `domain:errorText.code.${code}`;
  if (i18next.exists(key)) return tKey(key);
  const entry = failureEntry(code);
  return entry && line(i18next.t(`errors:${entry.code}.reason`), i18next.t(`errors:${entry.code}.next`));
}

function statusText(status: number): string {
  if (status === 401 || status === 403) return i18next.t('domain:errorText.code.unauthorized');
  if (status === 404) return i18next.t('domain:errorText.byStatus.notFound');
  if (status === 503) return i18next.t('domain:errorText.byStatus.unavailable');
  if (status >= 400 && status < 500) return i18next.t('domain:errorText.byStatus.invalid');
  return i18next.t(status >= 500 ? 'domain:errorText.byStatus.server' : 'domain:errorText.unknown');
}

/**
 * agentd is up but its handler failed (`internal_error`, or a 5xx other than 503 with no code): 「后台出错：<接口>」, never「后台服务未运行」.
 * null for anything else, so a 5xx with its own code keeps that code's sentence.
 */
function serverFaultText(f: { status: number; code?: string | null; body?: unknown }): string | null {
  if (f.code !== 'internal_error' && !(f.status >= 500 && f.status !== 503 && f.code === `http_${f.status}`)) return null;
  const route = (f.body as { route?: unknown } | null | undefined)?.route;
  return typeof route === 'string'
    ? i18next.t('domain:errorText.serverFault.route', { route })
    : i18next.t('domain:errorText.serverFault.status', { status: f.status });
}

/** Whether reading again can change a failed read: not one that was refused or asks for what is not there, nor one made while agentd
 *  was away, which agentdUp.ts reads again by itself. */
export function canReadAgain(e: unknown): boolean {
  const { code, status = 0 } = (e ?? {}) as { code?: string; status?: number };
  if (code === 'offline' || code === 'not_implemented') return false;
  return status < 400 || status >= 500 || failureEntry(code)?.retry === true;
}

/**
 * Why a call failed, in one sentence, the same on every page: a rejected agentd call, a rejected bridge op, or a reply's
 * `{status, code}`. `own`: a page's words for a code of which it can say more. `code` is set only when the sentence is
 * generic, for a tooltip or a copy action.
 */
export function explain(e: unknown, own: Readonly<Record<string, string>> = {}): { text: string; code: string | null } {
  const { code, detail } = bridgeFailure(e);
  const { status = 0, body } = (e ?? {}) as { status?: number; body?: unknown };
  const fault = serverFaultText({ status, code, body });
  if (fault) return { text: fault, code: null };
  if (isConflict(e)) return { text: conflictText(), code: null };
  if (status === 0 && (code === 'failed' || code === 'busy') && detail) return { text: detail, code: null };
  const known = (code && own[code]) || codeText(code);
  return known ? { text: known, code: null } : { text: statusText(status), code };
}

/** What a coding task's verify result says (dispatch.py, own.py and server.py stop_task). */
const VERIFY_REASONS = ['start_failed', 'not_started', 'interrupted', 'restart', 'stop_task'] as const;
type VerifyReason = (typeof VERIFY_REASONS)[number];

export function verifyText(v: { exit_code: number | null; reason: string | null }): string {
  if (v.reason) {
    return VERIFY_REASONS.includes(v.reason as VerifyReason)
      ? i18next.t(`domain:errorText.verify.reason.${v.reason as VerifyReason}`)
      : i18next.t('domain:errorText.verify.unfinished');
  }
  if (v.exit_code === 0) return i18next.t('domain:errorText.verify.passed');
  return i18next.t(v.exit_code == null ? 'domain:errorText.verify.unfinished' : 'domain:errorText.verify.failed');
}

/** What every page says when the shell refused a settings.save. */
export function saveRefused({ error, message }: { error?: string; message?: string }): string {
  console.warn('settings.save refused', error, message);
  return message ?? codeText(error) ?? i18next.t('shell:saveRefused');
}
