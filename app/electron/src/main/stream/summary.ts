// Only these fields reach the desktop panels: no action token, request, audio, image or proposal.
import type { CollaborationState } from '../../../../../protocol/ui-bridge/desktop.mts';
import { RESPONDING_PHASES } from '../../common/capture.ts';
import type { AgentdReply } from '../../common/screen-context.ts';

export function interruptDone(r: AgentdReply): boolean {
  return r.status === 200 || r.status === 409 && r.body?.error === 'stale_turn';
}

const phases: CollaborationState['phase'][] = ['review', 'manual', 'acting', 'listening', 'transcribing', 'responding',
  'dormant', 'waking', 'reconnecting'];
const reasons = new Set(['stopped', 'paused','permission_denied', 'capture_failed', 'connection_failed',
  'missing_api_key', 'chat_unavailable', 'invalid_key', 'rate_limit', 'quota', 'model_denied', 'plugin_off', 'secret_store_unavailable']);

export function collaborationState(s: Record<string, unknown>): CollaborationState {
  const on = s.on === true && typeof s.session_id === 'string' && !!s.session_id;
  const receiving = on && s.receiving === true && s.wanted === true && !s.capture_error;
  const phase = typeof s.phase === 'string' && RESPONDING_PHASES.includes(s.phase)
    ? 'responding' : s.phase === 'yielding' ? 'acting' : phases.find(key => key === s.phase);
  const ended = !on && typeof s.ended === 'string' ? (reasons.has(s.ended) ? s.ended : 'connection_failed') : null;
  return {
    on, receiving, ended, scope: s.scope === 'window' ? 'window' : 'display',
    phase: on ? s.wanted !== true ? 'paused' : phase ?? (receiving ? 'sharing' : 'waiting')
      : s.phase === 'starting' ? 'starting' : ended === null ? 'idle' : ended === 'stopped' ? 'stopped' : 'failed',
    pending: on && s.wanted === true && (phase === 'review' || phase === 'manual') && s.pending === 1 ? 1 : 0,
    ...(on && s.capture_error ? { capture_error: 'capture_failed' } : {}),
  };
}
