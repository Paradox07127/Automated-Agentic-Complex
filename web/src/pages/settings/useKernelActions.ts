import { getBridge } from '../../bridge';
import type { RuntimeInfo } from '../../domain';
import { bridgeFailure, codeText } from '../../domain/errorText';
import { kernelBreak } from '../../features/kernel';
import i18next from '../../i18n';
import { pluginKey } from '../../shell/plugins';
import { kernelOff } from '../../shell/switches';
import { useSettings } from './ctx';
import { RUNTIME_ERROR, RUNTIME_ERROR_UNKNOWN, type RuntimeError } from '../../domain/runtimeError';
import type { Vals } from './fields';
import { pluginOffText } from './registry';
import { runInTerminal } from './terminal';

/** The chain's nodes, by index. */
const NODE = ['installed', 'entry', 'signedIn'] as const;

/** What a readiness code says. plugin_off means a restart is due only while the kernel's plug-ins are saved on; otherwise the AI
 *  switch is off. */
export function runtimeProblem(code: string, kernel: string, vals: Vals): RuntimeError {
  const pluginsSaved = !kernelOff(kernel === 'pi', (id) => vals[pluginKey(id)] === true);
  if (code === 'plugin_off' && !pluginsSaved) {
    return { label: pluginOffText('light_ai'), fix: { row: 'plugins.light_ai', action: i18next.t('common:actions.turnOnInSettings') } };
  }
  return RUNTIME_ERROR[code] ?? RUNTIME_ERROR_UNKNOWN;
}

/** Kernel actions shared by the current-kernel card and the picker cards. */
export function useKernelActions() {
  const { model, recheckRuntime } = useSettings();
  const bridge = getBridge();
  const failed = (action: string) => (e: unknown) =>
    model.notify({ message: i18next.t('settings:overlays.failed', { action, reason: codeText(bridgeFailure(e).code) ?? i18next.t('settingsGroups:shared.unknownReason') }), severity: 'danger', persistent: true });
  return {
    onCopy: (cmd: string) =>
      void bridge.clipboard.writeText(cmd).then(() => model.notify({ message: i18next.t('settings:kernelActions.copied', { cmd }) }), failed(i18next.t('common:actions.copy'))),
    onRunInTerminal: (cmd: string) =>
      void runInTerminal(bridge, cmd).then(
        (how) =>
          model.notify(
            how === 'ran'
              ? { message: i18next.t('settings:kernelActions.ran', { cmd }) }
              : { message: i18next.t('settings:kernelActions.pasteToRun', { cmd }), persistent: true },
          ),
        failed(i18next.t('features:kernel.runInTerminal')),
      ),
    /** Applies at once through PUT /character/runtime, like 改用 on the desktop kernel card; not a draft. */
    onSwitch: async (id: string, name: string) => {
      if (!(await model.save({ kernel: id }, i18next.t('settings:kernelActions.switchTo', { name })))) return;
      model.setDraft(({ kernel: _applied, ...rest }) => rest);
      model.notify({ message: i18next.t('settings:kernelActions.switched', { name }), severity: 'success' });
    },
    /** Re-check; on failure the chain stays on the broken node and the toast names it. */
    recheck: async (name: string, id: string) => {
      const snap = await recheckRuntime();
      const r: RuntimeInfo | undefined = snap?.runtimes.find((x) => x.id === id);
      if (!snap || !r) return model.notify({ message: i18next.t('settings:kernelActions.recheckFailed'), severity: 'danger', persistent: true });
      const bi = kernelBreak(r);
      const node = NODE[bi];
      if (node) return model.notify({ message: i18next.t(`settings:kernelActions.stuck.${node}`, { name }), severity: 'warning', persistent: true });
      if (snap.selected === id && !snap.ready) {
        const problem = snap.error ? runtimeProblem(snap.error, id, model.vals).label : null;
        return model.notify({
          message: problem ? i18next.t('settings:kernelActions.notReadyWhy', { name, problem }) : i18next.t('settings:kernelActions.notReady', { name }),
          severity: 'warning',
          persistent: true,
        });
      }
      model.notify({ message: i18next.t('settings:kernelActions.ready', { name }), severity: 'success' });
    },
  };
}
