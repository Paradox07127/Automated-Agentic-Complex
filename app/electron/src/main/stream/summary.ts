// Only these fields reach the desktop panels. No action token, request, audio, image, proposal or cost ledger.
import { RESPONDING_PHASES } from '../../common/capture.ts';

export interface CollaborationState {
  on: boolean;
  scope: 'display' | 'desktop' | 'window';
  phase: 'idle' | 'starting' | 'waiting' | 'sharing' | 'listening' | 'transcribing' | 'responding' | 'acting'
    | 'review' | 'manual' | 'practice' | 'dormant' | 'waking' | 'reconnecting' | 'paused' | 'stopped' | 'failed';
  receiving: boolean;
  pending: 0 | 1;
  fps: 30 | 60;
  video: boolean;
  ended: string | null;
  capture_error?: string;
}

const phases: CollaborationState['phase'][] = ['review', 'manual', 'practice', 'acting', 'listening', 'transcribing', 'responding',
  'dormant', 'waking', 'reconnecting'];
const reasons = new Set(['stopped', 'paused','permission_denied', 'capture_failed', 'connection_failed',
  'missing_api_key', 'invalid_key', 'rate_limit', 'quota', 'model_denied', 'plugin_off', 'secret_store_unavailable']);

export function collaborationState(s: Record<string, unknown>): CollaborationState {
  const on = s.on === true && typeof s.session_id === 'string' && !!s.session_id;
  const receiving = on && s.receiving === true && s.wanted === true && !s.capture_error;
  const phase = typeof s.phase === 'string' && RESPONDING_PHASES.includes(s.phase)
    ? 'responding' : s.phase === 'yielding' ? 'acting' : phases.find(key => key === s.phase);
  const ended = !on && typeof s.ended === 'string' ? (reasons.has(s.ended) ? s.ended : 'connection_failed') : null;
  return {
    on, receiving, ended, scope: s.scope === 'desktop' || s.scope === 'display' ? s.scope : 'window',
    phase: on ? s.wanted !== true ? 'paused' : phase ?? (receiving ? 'sharing' : 'waiting')
      : s.phase === 'starting' ? 'starting' : ended === null ? 'idle' : ended === 'stopped' ? 'stopped' : 'failed',
    pending: on && s.wanted === true && (phase === 'review' || phase === 'manual') && s.pending === 1 ? 1 : 0,
    fps: s.fps === 60 ? 60 : 30, video: s.video === true,
    ...(on && s.capture_error ? { capture_error: 'capture_failed' } : {}),
  };
}
