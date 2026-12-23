import { AgentdCallError } from '../../bridge/agentd';
import { bridgeFailure, failureText } from '../../domain/errorText';
import i18next from '../../i18n';

/** Why a call to agentd or the shell failed, in words. */
export const reasonText = (e: unknown): string => failureText(e instanceof AgentdCallError ? e : { status: 0, ...bridgeFailure(e) }).text;

/** `reasonText`, which has no words for a feature that is off. */
export const reasonOrOff = (e: unknown): string => (bridgeFailure(e).code === 'plugin_off' ? i18next.t('surfaces:quickInput.pluginOff') : reasonText(e));
