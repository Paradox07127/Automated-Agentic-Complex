import { errorText } from '../../../../../protocol/ui-bridge/values.mts';
import { AgentdCallError } from '../../../bridge/agentd';
import { bridgeFailure, failureText } from '../../../domain/errorText';
import i18next from '../../../i18n';

export function why(e: unknown): string {
  const f = bridgeFailure(e);
  if (f.code === 'plugin_off') return i18next.t('surfaces:quickInput.pluginOff');
  if (e instanceof AgentdCallError) return failureText(e).text;
  if (f.detail) return f.detail;
  return errorText(e);
}
