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

/** Error codes a run ends with (runtime.py) that the user can act on, in words. */
function runError(code: string): { reason: string; fix?: string } | null {
  switch (code) {
    case 'scope_revoked':
      return { reason: i18next.t('domain:run.error.scope_revoked'), fix: i18next.t('domain:run.restoreAccess') };
    case 'timeout':
    case 'interrupted':
    case 'character_busy':
      return { reason: i18next.t(`domain:run.error.${code}`) };
    case 'cancelled':
      return { reason: i18next.t('common:status.canceled') };
    default:
      return null;
  }
}

const record = (v: unknown): Record<string, unknown> | null => (v != null && typeof v === 'object' ? (v as Record<string, unknown>) : null);

/** Why a failed run failed: a known code in words, else the backend's public message, with the model service's own
 *  text for it when agentd kept one; null unless the run failed. */
export function runFailure(w: WireRun | undefined): { reason: string; fix?: string; detail?: string } | null {
  const result = record(w?.result);
  if (!w || w.state !== 'failed' || !result) return null;
  const code = typeof result.error === 'string' ? result.error : '';
  const failure = record(result.failure);
  const message = failure?.public_message;
  const detail = typeof failure?.detail === 'string' && failure.detail ? { detail: failure.detail } : {};
  const known = runError(code);
  if (known) return { ...known, ...detail };
  const classified = codeText(typeof failure?.code === 'string' ? failure.code : null);
  if (classified) return { reason: classified, ...detail };
  if (code === 'api_error') return { reason: codeText(code)!, ...detail };
  return { reason: typeof message === 'string' ? message : code || i18next.t('domain:run.failed'), ...detail };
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
