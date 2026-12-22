import { codeText } from '../../domain/errorText';
import type { VisualStateKey } from '../../domain/states';
import i18next from '../../i18n';

/** Whether `v` is one of `ids`. */
const isIn = <K extends string>(ids: readonly K[], v: string): v is K => (ids as readonly string[]).includes(v);

/** Run states of /memory/runs (memory_service.py). */
type RunState = 'running' | 'completed' | 'committed' | 'no_new_knowledge' | 'rejected' | 'failed' | 'cancelled' | 'interrupted';
const RUN_LAMP: Readonly<Record<RunState, VisualStateKey>> = {
  running: 'running',
  completed: 'ok',
  committed: 'ok',
  no_new_knowledge: 'idle',
  rejected: 'failed',
  failed: 'failed',
  cancelled: 'cancelled',
  interrupted: 'interrupted',
};
const RUN_STATES = Object.keys(RUN_LAMP) as RunState[];
export const runState = (state: string): string | undefined => (isIn(RUN_STATES, state) ? i18next.t(`pipeline:labels.runState.${state}`) : undefined);

/** The result lamp of a memory run. */
export const runLamp = (state: string): { state: VisualStateKey; label: string } => ({ state: isIn(RUN_STATES, state) ? RUN_LAMP[state] : 'idle', label: runState(state) ?? i18next.t('pipeline:labels.otherState') });

export const isBad = (state: string) => state === 'failed' || state === 'rejected';

/** The sentence for a run's reason code; never the code itself. */
export const reasonText = (code: string): string => codeText(code) ?? i18next.t('pipeline:reasonUnknown');

/** Runtime backends (integration.py available_backends). */
export const BACKEND: Readonly<Record<string, string>> = { claude_agent_sdk: 'Claude Agent SDK', codex: 'Codex', pi: 'Pi', get acp() { return i18next.t('settings:rows.acpAgent'); }, claude: 'Claude Code' };

/** Observation request modes and results (server.py OBSERVED, capture.py settle reasons). */
const MODES = ['image', 'text', 'ocr'] as const;
export const modeLabel = (mode: string): string | undefined => (isIn(MODES, mode) ? i18next.t(`pipeline:labels.mode.${mode}`) : undefined);
type ObsResult = 'ready' | 'failed' | 'declined' | 'unavailable' | 'expired' | 'cancelled';
const OBS_RESULT: Readonly<Record<ObsResult, VisualStateKey>> = {
  ready: 'ok',
  failed: 'failed',
  declined: 'idle',
  unavailable: 'idle',
  expired: 'cancelled',
  cancelled: 'cancelled',
};
const OBS_RESULTS = Object.keys(OBS_RESULT) as ObsResult[];
export const obsResult = (state: string): { state: VisualStateKey; label: string } | undefined =>
  isIn(OBS_RESULTS, state) ? { state: OBS_RESULT[state], label: i18next.t(`pipeline:labels.obsResult.${state}`) } : undefined;
const OBS_REASONS = ['blacklisted', 'incognito', 'budget', 'timeout', 'paused', 'secure_input', 'capture_failed', 'permission_denied', 'window_gone', 'vision_error',
  'policy_changed', 'turn_cancelled', 'deleted', 'observation_not_permitted', 'ax_unavailable', 'ax_empty'] as const;
export const obsReason = (reason: string): string | undefined => (isIn(OBS_REASONS, reason) ? i18next.t(`pipeline:labels.obsReason.${reason}`) : undefined);

/** A failed /summary/runs row's `error`: the model service's failure code (transport.py FAILURE_MESSAGES) or semantic.py's own. */
const RUN_ERRORS = ['model_timeout', 'timeout', 'network', 'rate_limited', 'provider_overloaded', 'provider_error', 'auth_expired', 'credentials_rejected',
  'quota_exhausted', 'access_denied', 'context_too_long', 'model_unavailable', 'request_rejected', 'model_tools_unsupported', 'local_model_offline',
  'runner_disconnected', 'refusal', 'tool_failed', 'invalid_semantic_json', 'semantic_object_required', 'semantic_cancelled', 'knowledge_tool_failed',
  'usage_meter_failed'] as const;
export const runError = (code: string | null): string | undefined => (code != null && isIn(RUN_ERRORS, code) ? i18next.t(`pipeline:labels.runError.${code}`) : undefined);
