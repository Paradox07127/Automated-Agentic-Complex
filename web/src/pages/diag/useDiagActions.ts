import { useCallback, useRef, useState } from 'react';
import { getBridge } from '../../bridge';
import { OPS } from '../../features/fix';
import type { SupervisorTarget } from '../../bridge/protocol';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import i18next from '../../i18n';
import { navigate, type NavTarget } from '../../shell/nav';
import { toast } from '../../shell/toast';
import { procName, type ProcKey } from './status';
import { appNow } from '../../bridge/clock';
import { bridgeFailure } from '../../domain/errorText';
import type { ServiceId } from '../../../../protocol/ui-bridge/shell.mts';

export type RestartTarget = 'agentd' | 'avatar' | 'all';

/** Per-row action state after the user acted: restart in flight, or done. */
export type RowAction = { kind: 'restart'; phase: 'busy' | 'done'; at: number; text?: string };

/** The 日志 tab's source of a process row; voice runs inside agentd, the services share one log. */
const LOG_OF: Record<ProcKey, string> = { agentd: 'agentd', avatar: 'avatar', voice: 'voice', voiceText: 'voiceText', tts: 'services', tts_api: 'services', tts_openai: 'services', tts_breeze: 'services', motion: 'services', mocap: 'services', llm: 'services' };

/** 查看日志 opens that process's log on the 日志 tab. */
export const viewLogs = (key: ProcKey) => navigate({ page: 'diag', tab: 'logs', src: LOG_OF[key] });

/** A service's card in 功能, the compatible API's in 设置 › AI 引擎; the voice interfaces' services share the voice card. */
export const serviceTarget = (key: ServiceId): NavTarget => (key === 'llm' ? { page: 'settings', group: 'kernel', item: 'svc_llm' } : { page: 'features', item: `svc_${key.startsWith('tts') ? 'tts' : key}` });
export const serviceSettings = (key: ServiceId) => navigate(serviceTarget(key));

/** The restart dialog of a target. */
export const confirmOf = (target: RestartTarget): { title: string; note: string; danger: boolean; confirmLabel: string } => ({
  title: i18next.t(`diag:confirm.${target}.title`),
  note: i18next.t(`diag:confirm.${target}.note`),
  danger: target !== 'avatar',
  confirmLabel: target === 'agentd' ? i18next.t('common:actions.restartBackgroundService') : target === 'avatar' ? i18next.t('diag:shared.restartAvatar') : i18next.t('diag:confirm.all.label'),
});

/** A bridge op's rejection as one short reason; the shell may not implement the op. A `failed` detail may be a raw exception, so it is not shown. */
export const why = (e: unknown) => (bridgeFailure(e).code === 'not_implemented' ? i18next.t('diag:actions.notSupported') : i18next.t('diag:actions.failed'));

export function useCopyRaw() {
  return (text: string) => {
    getBridge()
      .clipboard.writeText(text)
      .then(() => toast(i18next.t('diag:actions.copiedRaw')))
      .catch((e: unknown) => toast(i18next.t('diag:actions.copyFailed', { why: why(e) }), { severity: 'danger' }));
  };
}

const names = (keys: SupervisorTarget[]) => keys.map(procName).join(i18next.t('appCommon:listSeparator'));

/** Restart and copy: every control shows progress in its row and ends with a toast. */
export function useDiagActions(now: number) {
  const [actions, setActions] = useState<Partial<Record<ProcKey, RowAction>>>({});
  // Every entry point goes through `restart`: a process in here is not asked again.
  const inFlight = useRef(new Set<SupervisorTarget>());

  const restart = useCallback(
    async (target: RestartTarget) => {
      const keys: SupervisorTarget[] = target === 'all' ? ['agentd', 'avatar'] : [target];
      const busy = keys.filter((k) => inFlight.current.has(k));
      if (busy.length > 0) return void toast(i18next.t('diag:actions.restarting', { names: names(busy) }));
      const back = await Promise.all(keys.map(async (k) => {
        inFlight.current.add(k);
        setActions((x) => ({ ...x, [k]: { kind: 'restart', phase: 'busy', at: now } }));
        const up = await getBridge().supervisor.restart(k).then(() => true, () => false);
        inFlight.current.delete(k);
        const at = appNow();
        const text = up ? i18next.t('diag:actions.restarted', { time: formatClock(at) }) : i18next.t('diag:actions.restartFailedMark');
        setActions((x) => ({ ...x, [k]: { kind: 'restart', phase: 'done', at, text } }));
        return up;
      }));
      const ok = keys.filter((_, i) => back[i]), bad = keys.filter((_, i) => !back[i]);
      if (bad.length === 0) toast(i18next.t(target === 'all' ? 'diag:actions.restartedAll' : 'diag:actions.restartedNames', { names: names(ok) }), { severity: 'success' });
      else toast(ok.length ? i18next.t('diag:actions.restartedSome', { ok: names(ok), bad: names(bad) }) : i18next.t('diag:actions.notBack', { names: names(bad) }), { severity: 'danger' });
    },
    [now],
  );

  /** The shell builds the report itself; it holds no conversation text. */
  const copyDiag = useCallback(() => {
    void OPS['app.action copy_diagnostics']!().then(({ message, ...opts }) => toast(message, opts));
  }, []);

  return { actions, restart, copyDiag };
}
