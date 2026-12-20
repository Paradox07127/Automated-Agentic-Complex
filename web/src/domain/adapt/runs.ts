// agentd run rows → domain objects.
import i18next from '../../i18n';
import { codeText } from '../errorText';
import type { RunPhase, RunState } from '../states';
import { secToMs, secToMsOrNull } from '../units';
import type { WireRun } from '../wire';
import type { ActiveRun, Run, Task } from '../work';

export function fromRun(w: WireRun): Run {
  return {
    run_id: w.run_id,
    task_id: w.task_id,
    conversation_id: w.conversation_id,
    generation: w.generation,
    started_at: secToMs(w.started_at),
    ended_at: secToMsOrNull(w.ended_at),
    state: w.state as RunState,
  };
}

/** Why a run or a reply failed: the sentence of its failure's code or of its error code, else agentd's public message, else `fallback`. */
export function failureReason(failure: { code?: unknown; public_message?: unknown } | null | undefined, error: string | null | undefined, fallback: string): { reason: string; code: string | null } {
  const code = [failure?.code, error].find((c): c is string => typeof c === 'string' && !!codeText(c)) ?? null;
  const message = failure?.public_message;
  return { reason: codeText(code) ?? (typeof message === 'string' ? message : fallback), code };
}

const record = (v: unknown): Record<string, unknown> | null => (v != null && typeof v === 'object' ? (v as Record<string, unknown>) : null);

/** Why a failed run failed (failureReason; a code without words reads as itself), with the model service's own
 *  text for it when agentd kept one; null unless the run failed. */
export function runFailure(w: WireRun | undefined): { reason: string; fix?: string; detail?: string } | null {
  const result = record(w?.result);
  if (!w || w.state !== 'failed' || !result) return null;
  const code = typeof result.error === 'string' ? result.error : '';
  const failure = record(result.failure);
  const detail = typeof failure?.detail === 'string' && failure.detail ? { detail: failure.detail } : {};
  const { reason } = failureReason(failure, code, code || i18next.t('domain:run.failed'));
  return { reason, ...(code === 'scope_revoked' ? { fix: i18next.t('domain:run.restoreAccess') } : {}), ...detail };
}

const RUN_PHASE: Readonly<Record<string, RunPhase>> = {
  waiting_user: 'awaiting',
};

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
      phase: RUN_PHASE[r.state] ?? null,
      started_at: secToMs(r.started_at),
      since: secToMs(r.state_since),
      plan: null,
    };
  }
  return out;
}
