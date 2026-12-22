// agentd and bridge error codes as one sentence for the user; a code no table has words for is shown beside neutral words.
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

const CJK = /[一-鿿]/;

/** What the user reads for a failure: the table's reason and next step; for a code it lacks, neutral words naming `component`
 *  (or the layer's own Chinese detail, for a layer that still sends one). `code` is set only when the page should show it; `logs`
 *  when the next step points to the log. */
export function failureWords(f: Failure, component?: FailureComponent): { reason: string; next: string; severity: FailureSeverity; code: string | null; logs: boolean } {
  const entry = failureEntry(f.code);
  if (entry) {
    return {
      reason: i18next.t(`errors:${entry.code}.reason`),
      next: i18next.t(`errors:${entry.code}.next`),
      severity: entry.severity,
      code: null,
      logs: entry.user_next.includes(i18next.t('common:nav.logs', { lng: 'zh-Hans' })),
    };
  }
  // A layer that still sends a Chinese sentence in place of a code.
  if (f.detail && CJK.test(f.detail)) return { reason: f.detail, next: '', severity: 'error', code: null, logs: false };
  const reason = i18next.t(`domain:errorText.unfinished.${component ?? 'any'}`);
  return { reason, next: i18next.t('domain:errorText.checkLogDetails'), severity: 'error', code: f.code || null, logs: true };
}

/** `reason`, then `code` and `next` when given, as one line. */
function line(reason: string, code: string | null, next: string): string {
  if (code) return next ? i18next.t('domain:errorText.line.reasonCodeNext', { reason, code, next }) : i18next.t('domain:errorText.line.reasonCode', { reason, code });
  return next ? i18next.t('domain:errorText.line.reasonNext', { reason, next }) : reason;
}

/** A failure as one line, for a toast or a status line: reason, next step, and the code when the table lacks it. */
export function failureLine(f: Failure, component?: FailureComponent): string {
  const w = failureWords(f, component);
  return line(w.reason, w.code, w.next);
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

/** What a page says for a conflict code (isConflict in bridge/agentd.ts). */
export const conflictText = (): string => i18next.t('domain:errorText.conflict');

/** The Shell verified a visible character catalog change whose directory sync failed. */
export const CATALOG_SYNC_UNCONFIRMED = 'catalog_sync_unconfirmed';
export const catalogSyncWarning = (): string => i18next.t('domain:errorText.catalogSyncWarning');

/** The sentence for a known code (protocol/i18n domain `errorText.code`, then the shared failure table); null for any other. */
export function codeText(code: string | null | undefined): string | null {
  if (!code) return null;
  const key = `domain:errorText.code.${code}`;
  if (i18next.exists(key)) return tKey(key);
  const entry = failureEntry(code);
  return entry && line(i18next.t(`errors:${entry.code}.reason`), null, i18next.t(`errors:${entry.code}.next`));
}


/** A sentence by status alone, for a code nobody mapped. */
function statusText(status: number): string {
  if (status === 0) return i18next.t('domain:errorText.byStatus.notSent');
  if (status === 401 || status === 403) return i18next.t('domain:errorText.code.unauthorized');
  if (status === 404) return i18next.t('domain:errorText.byStatus.notFound');
  if (status === 503) return i18next.t('domain:errorText.byStatus.unavailable');
  if (status >= 400 && status < 500) return i18next.t('domain:errorText.byStatus.invalid');
  return i18next.t('domain:errorText.byStatus.server');
}

/**
 * agentd is up but its handler failed (`internal_error`, or a 5xx other than 503 with no code): 「后台出错：<接口>」, never「后台服务未运行」.
 * null for anything else, so a 5xx with its own code keeps that code's sentence.
 */
export function serverFaultText(f: { status: number; code?: string | null; body?: unknown }): string | null {
  if (f.code !== 'internal_error' && !(f.status >= 500 && f.status !== 503 && f.code === `http_${f.status}`)) return null;
  const route = (f.body as { route?: unknown } | null | undefined)?.route;
  return typeof route === 'string'
    ? i18next.t('domain:errorText.serverFault.route', { route })
    : i18next.t('domain:errorText.serverFault.status', { status: f.status });
}

/**
 * A failed read or write as one sentence: the code's sentence, agentd's own detail when it is Chinese, else a sentence by status.
 * `code` is set only when the sentence is generic, so the page can keep it in a tooltip or a copy action.
 */
export function failureText(f: { status: number; code?: string | null; detail?: string | null; body?: unknown }): { text: string; code: string | null } {
  const fault = serverFaultText(f);
  if (fault) return { text: fault, code: null };
  const known = codeText(f.code);
  if (known) return { text: known, code: null };
  if (f.detail && CJK.test(f.detail)) return { text: f.detail, code: null };
  return { text: statusText(f.status), code: f.code ?? null };
}

/** What a coding task's verify result says (tasks.py verify, dispatch.py verify_rejected, own.py and server.py stop_task). */
const VERIFY_REASONS = ['no_verify_cmd', 'timeout', 'not_started', 'interrupted', 'restart', 'stop_task', 'verify_rejected'] as const;
type VerifyReason = (typeof VERIFY_REASONS)[number];

/** One line for a coding task's verify result; the exit code decides when there is no reason. */
export function verifyText(v: { exit_code: number | null; reason: string | null }): string {
  if (v.reason) {
    return VERIFY_REASONS.includes(v.reason as VerifyReason)
      ? i18next.t(`domain:errorText.verify.reason.${v.reason as VerifyReason}`)
      : i18next.t('domain:errorText.verify.unfinished');
  }
  if (v.exit_code === 0) return i18next.t('domain:errorText.verify.passed');
  return i18next.t(v.exit_code == null ? 'domain:errorText.verify.unfinished' : 'domain:errorText.verify.failed');
}

export interface CallErrorShape {
  status: number;
  code: string;
  detail?: string;
  body: unknown;
}

const asAgentdCallError = (e: unknown): CallErrorShape | null =>
  e instanceof Error && e.name === 'AgentdCallError' ? (e as unknown as CallErrorShape) : null;

/** One short reason for a failed read in diag / pipeline sheets. */
export function readReasonText(e: unknown, codes?: Readonly<Record<string, string>>): string {
  const err = asAgentdCallError(e);
  if (!err) return i18next.t('domain:errorText.read.failed');
  if (err.code === 'offline') return i18next.t('domain:errorText.code.offline');
  const fault = serverFaultText(err);
  if (fault) return fault;
  if (codes && err.code in codes) return codes[err.code]!;
  return err.status === 0 ? i18next.t('domain:errorText.read.notSent') : i18next.t('domain:errorText.read.status', { status: err.status });
}

/** One short line for a failed agentd call with page-specific codes and fallback wording. */
export function callErrorText(
  e: unknown,
  opts: {
    codes?: Readonly<Record<string, string>>;
    isConflict?: (e: unknown) => boolean;
    bridgeRefused?: ReadonlySet<string>;
    bridgeRefusedText?: string;
    fallback?: (e: CallErrorShape) => string;
  } = {},
): string {
  const err = asAgentdCallError(e);
  if (!err) return i18next.t('domain:errorText.call.unfinished');
  if (err.code === 'offline') return i18next.t('domain:errorText.code.offline');
  const fault = serverFaultText(err);
  if (fault) return fault;
  if (opts.isConflict?.(e)) return conflictText();
  if (opts.bridgeRefusedText && opts.bridgeRefused?.has(err.code)) return opts.bridgeRefusedText;
  return opts.codes?.[err.code] ?? codeText(err.code) ?? (opts.fallback ? opts.fallback(err) : i18next.t('domain:errorText.call.refused', { status: err.status }));
}
