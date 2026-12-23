import { AgentdCallError, isConflict } from '../../bridge/agentd';
import { codeText, conflictText, serverFaultText } from '../../domain/errorText';
import i18next from '../../i18n';
import { MAX_MESSAGE } from '../../../../protocol/ui-bridge/desktop.mts';
import { MAX_TITLE } from './ConvList';

/** Short reasons for agentd's codes on this page; anything else says the request was refused. */
const REASONS = [
  'busy',
  'no_llm',
  'no_history',
  'archived',
  'conversation_not_active',
  'unknown_conversation',
  'invalid_text',
  'invalid_title',
  'native_harness_required',
  'character_runtime_unavailable',
  'invalid_answers',
  'invalid_approval',
  'approval_expired',
  'not_implemented',
  'switching',
  // The say route's command refusals (turns.py _run_command): nothing changed elsewhere.
  'no_pending_approval',
  'ambiguous_approval',
  'scope_changed',
  'scope_revoked',
  'scope_expired',
  'unknown_scope',
  'idempotency_conflict',
  'character_not_present',
  'not_stopped',
] as const;

/** `max` is the limit invalid_title or invalid_text names; the other sentences name none. */
const reason = (code: string | undefined): string | undefined =>
  (REASONS as readonly string[]).includes(code ?? '')
    ? i18next.t(`chat:reasons.${code as (typeof REASONS)[number]}`, { max: code === 'invalid_title' ? MAX_TITLE : MAX_MESSAGE })
    : undefined;

/** `said`: a failure the page has worded already (switchCharacter). */
export function reasonOf(e: unknown): string {
  if (!(e instanceof AgentdCallError)) {
    const f = e as { said?: string; code?: string } | null;
    return f?.said ?? reason(f?.code) ?? i18next.t('chat:reasons.unfinished');
  }
  if (e.code === 'offline') return i18next.t('chat:reasons.offline');
  const fault = serverFaultText(e);
  if (fault) return fault;
  if (e.status === 503 && (e.body as { runtime?: unknown } | null)?.runtime != null) return i18next.t('chat:reasons.kernelNotReady');
  if (isConflict(e)) return conflictText();
  return reason(e.code) ?? codeText(e.code) ?? i18next.t('chat:reasons.refused');
}

/** For a job start or a 继续: an unready kernel (503 with its runtime) gets the code's own sentence, which says where to fix it. */
export const kernelReasonOf = (e: unknown): string =>
  (e instanceof AgentdCallError && e.status === 503 && (e.body as { runtime?: unknown } | null)?.runtime != null && codeText(e.code)) || reasonOf(e);
