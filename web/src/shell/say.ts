import { AgentdCallError, get, post } from '../bridge/agentd';
import type { DesktopPresenceResponse } from '../bridge/agentd-routes.generated';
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
 *  the same key, so agentd answers a say it already took with its first reply; after any answer a new key, as agentd replays it.
 *  `shown`: the label of the button that sends `text`, when she wrote both; agentd gives words other than the
 *  label to no program.
 *  `to`: who was answering at the first press, kept for 重试; where that could not be read, '' lets no program have the line. */
export async function ask(text: string, shown?: string, key: string = crypto.randomUUID(), to?: string) {
  const answering = to ?? (shown === undefined || shown === text ? await get<DesktopPresenceResponse>('/desktop/presence').then((p) => p.answering_id ?? '', () => '') : undefined);
  try {
    await post('/say', { text, shown, answering }, { 'Idempotency-Key': key });
    navigate({ page: 'chat' });
  } catch (e) {
    if (timedOut(e)) toast(i18next.t('shell:palette.ask.timedOut', { text: ellipsize(text, 16) }), { severity: 'warning', action: { label: i18next.t('shell:palette.ask.look'), onClick: () => navigate({ page: 'chat' }) } });
    else toast(i18next.t('shell:palette.ask.fail', { reason: explain(e).text }), { severity: 'danger', action: { label: i18next.t('common:actions.retry'), onClick: () => void ask(text, shown, offline(e) ? key : undefined, answering) } });
  }
}
