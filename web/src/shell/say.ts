import { AgentdCallError, post } from '../bridge/agentd';
import { ellipsize } from '../domain';
import { explain } from '../domain/errorText';
import i18next from '../i18n';
import { navigate } from './nav';
import { toast } from './toast';

/** agentd took the request but did not answer in time. */
export const timedOut = (e: unknown) => e instanceof AgentdCallError && e.status === 0 && e.code === 'timeout';
/** The bridge says offline also when the connection dropped after agentd took the request. */
export const offline = (e: unknown) => e instanceof AgentdCallError && e.status === 0 && e.code === 'offline';

/** `text` as the user's line in her current topic, then 对话 to read her answer. 重试 after a dropped connection sends
 *  the same key, so agentd answers a say it already took with its first reply; after any answer a new key, as agentd replays it. */
export async function ask(text: string, key: string = crypto.randomUUID()) {
  try {
    await post('/say', { text }, { 'Idempotency-Key': key });
    navigate({ page: 'chat' });
  } catch (e) {
    if (timedOut(e)) toast(i18next.t('shell:palette.ask.timedOut', { text: ellipsize(text, 16) }), { severity: 'warning', action: { label: i18next.t('shell:palette.ask.look'), onClick: () => navigate({ page: 'chat' }) } });
    else toast(i18next.t('shell:palette.ask.fail', { reason: explain(e).text }), { severity: 'danger', action: { label: i18next.t('common:actions.retry'), onClick: () => void ask(text, offline(e) ? key : undefined) } });
  }
}
