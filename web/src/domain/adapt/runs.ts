// Why a run failed, in words.
import i18next from '../../i18n';
import { asObject } from '../../../../protocol/ui-bridge/values.mts';
import { codeText, failureLine } from '../errorText';
import type { WorkStepsResponse } from '../../bridge/agentd-routes.generated';

/** Why a run or a reply failed: the sentence of its failure's code or of its error code, else `fallback`. */
export function failureReason(failure: { code?: unknown } | null | undefined, error: string | null | undefined, fallback: string): { reason: string; code: string | null } {
  const code = [failure?.code, error].find((c): c is string => typeof c === 'string' && !!codeText(c)) ?? null;
  return { reason: codeText(code) ?? fallback, code };
}

/** Why a failed run failed (failureReason; a code without words reads as the neutral unknown-cause line), with the
 *  model service's own text for it when agentd kept one; null when it did not. */
export function runFailure(failed: WorkStepsResponse['failed']): { reason: string; fix?: string; detail?: string } | null {
  if (!failed) return null;
  const code = failed.error ?? '';
  const failure = asObject(failed.failure);
  const detail = typeof failure?.detail === 'string' && failure.detail ? { detail: failure.detail } : {};
  const { reason } = failureReason(failure, code, code ? failureLine({ code }) : i18next.t('domain:run.failed'));
  return { reason, ...(code === 'scope_revoked' ? { fix: i18next.t('domain:run.restoreAccess') } : {}), ...detail };
}
