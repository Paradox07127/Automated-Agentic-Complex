import { getBridge, type SayRequest, type SayResult } from '../../../bridge';
import i18next from '../../../i18n';
import { reasonOrOff } from '../reason';

/** Sends `request` to her; resolves with the sentence that says why it did not go out, or null once it did. `onLine` gets the id of her answer. */
export async function sayOrWhy(request: SayRequest, onLine?: (line: string) => void): Promise<string | null> {
  const r = await getBridge().desktop.say(request).catch((e: unknown): SayResult => ({ ok: false, reason: 'rejected', detail: reasonOrOff(e) }));
  if (r.ok) {
    if (r.line) onLine?.(r.line);
    return null;
  }
  if (r.reason !== 'rejected') return i18next.t(`surfaces:bubble.offerFailed.${r.reason}`);
  return i18next.t('surfaces:shared.sendFailed', { reason: r.code === 'plugin_off' ? i18next.t('surfaces:quickInput.pluginOff') : r.detail ?? i18next.t('shell:desktop.notAccepted') });
}
