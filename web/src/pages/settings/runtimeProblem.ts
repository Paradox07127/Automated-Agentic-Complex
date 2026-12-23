import { runtimeErrorOr, type RuntimeError } from '../../domain/runtimeError';
import i18next from '../../i18n';
import { pluginKey } from '../../shell/plugins';
import { kernelOff } from '../../shell/switches';
import type { Vals } from './fields';
import { pluginOffText } from './registry';

/** What a readiness code says; plugin_off means a restart is due only while the kernel's plug-ins are saved on. */
export function runtimeProblem(code: string, kernel: string, vals: Vals): RuntimeError {
  const pluginsSaved = !kernelOff(kernel === 'pi', (id) => vals[pluginKey(id)] === true);
  if (code === 'plugin_off' && !pluginsSaved) {
    return { label: pluginOffText('light_ai'), fix: { row: 'plugins.light_ai', action: i18next.t('common:actions.turnOnInSettings') } };
  }
  return runtimeErrorOr(code);
}
