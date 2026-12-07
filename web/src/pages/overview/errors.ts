import { AgentdCallError, BRIDGE_REFUSED, isConflict } from '../../bridge/agentd';
import { codeText, conflictText, serverFaultText } from '../../domain/errorText';
import i18next from '../../i18n';
import { isPluginOff } from '../../shell/plugins';

/** A read of a route whose plug-in agentd does not run (yet) answers `none`: the page shows nothing for it. */
export const orNone = <T>(read: Promise<T>, none: T): Promise<T> =>
  read.catch((e: unknown) => {
    if (isPluginOff(e)) return none;
    throw e;
  });

/** Short Chinese reason for a failed call; never the raw reply. */
export function errText(e: unknown): string {
  if (!(e instanceof AgentdCallError)) return i18next.t('overview:err.client');
  if (e.code === 'offline') return i18next.t('overview:err.offline');
  const fault = serverFaultText(e);
  if (fault) return fault;
  if (isConflict(e)) return conflictText();
  if (e.status === 0) return BRIDGE_REFUSED.has(e.code) ? i18next.t('overview:err.refused') : i18next.t('overview:err.unfinished');
  const known = codeText(e.code);
  if (known) return known;
  if (e.status === 401) return i18next.t('overview:err.unauthorized');
  if (e.status === 404) return i18next.t('overview:err.notFound');
  if (e.status === 400) return i18next.t('overview:err.badRequest');
  if (e.status === 503) return i18next.t('overview:err.unavailable');
  return i18next.t('overview:err.server', { status: e.status });
}
