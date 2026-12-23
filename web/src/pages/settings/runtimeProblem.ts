import { runtimeErrorOr, type RuntimeError } from '../../domain/runtimeError';
import i18next from '../../i18n';
import type { Vals } from './fields';
import { pluginOffText } from './registry';

/** What a readiness code says; plugin_off means a restart is due only while 「AI 对话」 is saved on. */
export function runtimeProblem(code: string, vals: Vals): RuntimeError {
  if (code === 'plugin_off' && vals['plugins.light_ai'] !== true) {
    return { label: pluginOffText('light_ai'), fix: { row: 'plugins.light_ai', action: i18next.t('common:actions.turnOnInSettings') } };
  }
  return runtimeErrorOr(code);
}
