import { getBridge } from '../../bridge';
import type { RuntimeInfo } from '../../domain';
import { kernelBreak } from '../../features/kernel';
import i18next from '../../i18n';
import { bridgeReason } from './api';
import { useSettings } from './ctx';
import { runtimeProblem } from './runtimeProblem';
import { runInTerminal } from './terminal';

const NODE = ['installed', 'entry', 'signedIn'] as const;

export function useKernelActions() {
  const { model, recheckRuntime } = useSettings();
  const bridge = getBridge();
  const failed = (action: string) => (e: unknown) =>
    model.notify({ message: i18next.t('settings:overlays.failed', { action, reason: bridgeReason(e) }), severity: 'danger', persistent: true });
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
