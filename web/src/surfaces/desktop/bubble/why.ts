import { AgentdCallError } from '../../../bridge/agentd';
import { bridgeFailure, failureText } from '../../../domain/errorText';
import i18next from '../../../i18n';

export function why(e: unknown): string {
  if (e instanceof AgentdCallError) {
    if (e.code === 'plugin_off') return i18next.t('surfaces:quickInput.pluginOff');
    return failureText(e).text;
  }
  const f = bridgeFailure(e);
  if (f.code === 'plugin_off') return i18next.t('surfaces:quickInput.pluginOff');
  if (f.detail) return f.detail;
  return e instanceof Error ? e.message : String(e);
}
