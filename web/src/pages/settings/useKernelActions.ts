import { getBridge } from '../../bridge';
import type { RuntimeInfo } from '../../domain';
import { kernelBreak } from '../../features/kernel';
import i18next from '../../i18n';
import { bridgeReason } from './api';
import { useSettings } from './ctx';
import { pluginKey } from '../../shell/plugins';
import { runtimeProblem } from './runtimeProblem';
import { runInTerminal } from './terminal';

const OTHERS = pluginKey('harness_bridge');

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
    /** Saves the engine with what `agent` picks for it, and without the provider, model and effort of the one before; its plug-in goes on once agentd took it. */
    onSwitch: async (id: string, name: string, agent?: { acpAgent: string; acpLauncher: string }) => {
      const what = i18next.t('settings:kernelActions.switchTo', { name });
      const was = Object.fromEntries(['kernel', 'provider', 'mainModel', 'mainEffort', 'acct', 'runsrc', ...Object.keys(agent ?? {})].map((k) => [k, model.vals[k] ?? null]));
      const plugIn = id !== 'pi' && model.vals[OTHERS] !== true;
      if (!(await model.save({ kernel: id, provider: '', mainModel: '', mainEffort: '', ...agent }, what))) return;
      if (plugIn && !(await model.save({ [OTHERS]: true }, what))) return void (await model.save(was, what));
      const undo = async () => {
        if ((await model.save(was, what)) && plugIn) await model.save({ [OTHERS]: false }, what);
      };
      model.notify({ message: i18next.t('settings:kernelActions.switched', { name }), action: { label: i18next.t('common:actions.undo'), onClick: () => void undo() } });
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
