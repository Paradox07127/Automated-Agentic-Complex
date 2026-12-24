import { AgentdCallError } from '../../bridge/agentd';
import { codeText, explain } from '../../domain/errorText';
import i18next from '../../i18n';
import { MAX_MESSAGE } from '../../../../protocol/ui-bridge/desktop.mts';
import { MAX_TITLE } from './ConvList';

/** An unready engine: 503 with its runtime. */
const kernelDown = (e: unknown): e is AgentdCallError =>
  e instanceof AgentdCallError && e.status === 503 && (e.body as { runtime?: unknown } | null)?.runtime != null;

/** `said`: a failure the page has worded already (switchCharacter). */
export function reasonOf(e: unknown): string {
  if (kernelDown(e)) return i18next.t('chat:reasons.kernelNotReady');
  return (e as { said?: string } | null)?.said ?? explain(e, {
    invalid_text: i18next.t('chat:reasons.invalid_text', { max: MAX_MESSAGE }),
    invalid_title: i18next.t('chat:reasons.invalid_title', { max: MAX_TITLE }),
  }).text;
}

/** For a job start or a 继续: an unready engine gets the code's own sentence, which says where to fix it. */
export const kernelReasonOf = (e: unknown): string => (kernelDown(e) && codeText(e.code)) || reasonOf(e);
