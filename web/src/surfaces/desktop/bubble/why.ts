import { errorText } from '../../../../../protocol/ui-bridge/values.mts';
import { getBridge, type SayRequest, type SayResult } from '../../../bridge';
import { AgentdCallError } from '../../../bridge/agentd';
import { bridgeFailure, failureText } from '../../../domain/errorText';
import i18next from '../../../i18n';

export function why(e: unknown): string {
  const f = bridgeFailure(e);
  if (f.code === 'plugin_off') return i18next.t('surfaces:quickInput.pluginOff');
  if (e instanceof AgentdCallError) return failureText(e).text;
  return f.detail || errorText(e);
}

/** Sends `request` to her; resolves with the sentence that says why it did not go out, or null once it did. */
export async function sayOrWhy(request: SayRequest): Promise<string | null> {
  const r = await getBridge().desktop.say(request).catch((e: unknown): SayResult => ({ ok: false, reason: 'rejected', detail: why(e) }));
  if (r.ok) return null;
  if (r.reason !== 'rejected') return i18next.t(`surfaces:bubble.offerFailed.${r.reason}`);
  return i18next.t('surfaces:shared.sendFailed', { reason: r.code === 'plugin_off' ? i18next.t('surfaces:quickInput.pluginOff') : r.detail ?? i18next.t('shell:desktop.notAccepted') });
}
