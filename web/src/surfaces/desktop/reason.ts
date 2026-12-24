import { explain } from '../../domain/errorText';
import i18next from '../../i18n';

/** Why a call to agentd or the shell failed, in words. */
export const reasonText = (e: unknown): string => explain(e).text;

export const reasonOrOff = (e: unknown): string => explain(e, { plugin_off: i18next.t('surfaces:quickInput.pluginOff') }).text;
