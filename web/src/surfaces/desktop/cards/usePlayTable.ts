import { AgentdCallError } from '../../../bridge/agentd';
import { failureText } from '../../../domain/errorText';
import i18next from '../../../i18n';

/** The toast for a step agentd refused or the bridge did not complete. */
export function stepFailure(e: unknown): string {
  const code = e instanceof AgentdCallError ? e.code : null;
  if (code === 'no_game') return i18next.t('play:error.noGame');
  if (code === 'illegal_action') return i18next.t('play:error.illegal');
  const reason = e instanceof AgentdCallError ? failureText(e).text : String(e);
  return i18next.t('play:error.other', { reason });
}
