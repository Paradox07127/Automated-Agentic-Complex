// agentd run rows → domain objects.
import i18next from '../../i18n';
import { asObject } from '../../../../protocol/ui-bridge/values.mts';
import { codeText, failureLine } from '../errorText';
import type { RunState } from '../states';
import { secToMs } from '../units';
import type { WireRun } from '../wire';
import type { ActiveRun, Task } from '../work';

/** Why a run or a reply failed: the sentence of its failure's code or of its error code, else `fallback`. agentd's
 *  public_message is Chinese in every display language, so it is never shown. */
export function failureReason(failure: { code?: unknown } | null | undefined, error: string | null | undefined, fallback: string): { reason: string; code: string | null } {
  const code = [failure?.code, error].find((c): c is string => typeof c === 'string' && !!codeText(c)) ?? null;
  return { reason: codeText(code) ?? fallback, code };
}

/** Why a failed run failed (failureReason; a code without words reads as the neutral unknown-cause line), with the
 *  model service's own text for it when agentd kept one; null unless the run failed. */
export function runFailure(w: WireRun | undefined): { reason: string; fix?: string; detail?: string } | null {
  const result = asObject(w?.result);
  if (!w || w.state !== 'failed' || !result) return null;
  const code = typeof result.error === 'string' ? result.error : '';
  const failure = asObject(result.failure);
  const detail = typeof failure?.detail === 'string' && failure.detail ? { detail: failure.detail } : {};
  const { reason } = failureReason(failure, code, code ? failureLine({ code }) : i18next.t('domain:run.failed'));
  return { reason, ...(code === 'scope_revoked' ? { fix: i18next.t('domain:run.restoreAccess') } : {}), ...detail };
}

/** Live runs (running or waiting_user) keyed by the canonical id of the task row whose run_id they are (tk:86). */
export function indexActiveRuns(runs: readonly WireRun[], tasks: readonly Task[]): Record<string, ActiveRun> {
  const out: Record<string, ActiveRun> = {};
  for (const r of runs) {
    if (r.state !== 'running' && r.state !== 'waiting_user') continue;
    const task = tasks.find((t) => t.run_id === r.run_id);
    if (!task) continue;
    out[task.id] = {
      run_id: r.run_id,
      task_id: r.task_id,
      generation: r.generation,
      conversation_id: r.conversation_id,
      state: r.state as RunState,
      phase: r.state === 'waiting_user' ? 'awaiting' : null,
      started_at: secToMs(r.started_at),
      since: secToMs(r.state_since),
      plan: null,
    };
  }
  return out;
}
