import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getBridge } from '../../bridge';
import type { ProcessState, SupervisorTarget } from '../../bridge/protocol';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import i18next from '../../i18n';
import { navigate, type NavTarget } from '../../shell/nav';
import { useToast, type PushToast } from '../../shell/toast';
import { parseChild, procName, type ProcKey } from './status';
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
export const serviceTarget = (key: ServiceId): NavTarget => ({ page: 'settings', group: key === 'llm' ? 'kernel' : 'perm', item: `svc_${key.startsWith('tts') ? 'tts' : key}` });
export const serviceSettings = (key: ServiceId) => navigate(serviceTarget(key));

/** The restart dialog of a target. */
export const confirmOf = (target: RestartTarget): { title: string; note: string; danger: boolean; label: string } => ({
  title: i18next.t(`diag:confirm.${target}.title`),
  note: i18next.t(`diag:confirm.${target}.note`),
  danger: target !== 'avatar',
  label: target === 'agentd' ? i18next.t('common:actions.restartBackgroundService') : target === 'avatar' ? i18next.t('diag:shared.restartAvatar') : i18next.t('diag:confirm.all.label'),
});

/** A bridge op's rejection as one short reason; the shell may not implement the op. A `failed` detail may be a raw exception, so it is not shown. */
export const why = (e: unknown) => (bridgeFailure(e).code === 'not_implemented' ? i18next.t('diag:actions.notSupported') : i18next.t('diag:actions.failed'));

/** Copies raw text to the clipboard and says so, or why not. */
export function useCopyRaw() {
  const toast = useToast();
  return (text: string) => {
    getBridge()
      .clipboard.writeText(text)
      .then(() => toast(i18next.t('diag:actions.copiedRaw')))
      .catch((e: unknown) => toast(i18next.t('diag:actions.copyFailed', { why: why(e) }), { severity: 'danger' }));
  };
}

/** How long a dispatched restart waits for supervisor.state to show the process up again. */
const RESTART_WAIT_MS = 60_000;
/** How often supervisor.state is read again meanwhile: the diag stream that re-reads it is off while paused. */
const RESTART_POLL_MS = 1_000;

/** One restart the shell took: each process's state and pid when it was asked, and how each came back. */
interface Restart {
  target: RestartTarget;
  keys: SupervisorTarget[];
  from: Partial<Record<SupervisorTarget, ProcessState>>;
  result: Partial<Record<SupervisorTarget, 'ok' | 'failed'>>;
  timer?: ReturnType<typeof setTimeout>;
  poll?: ReturnType<typeof setInterval>;
}

const names = (keys: SupervisorTarget[]) => keys.map(procName).join(i18next.t('appCommon:listSeparator'));

/** Restart and copy: every control shows progress in its row and ends with a toast. A restart is done when
 *  supervisor.state (`sup`) shows the process running with a new pid, or failed. */
export function useDiagActions(now: number, toast: PushToast, sup: Partial<Record<SupervisorTarget, ProcessState>> | null) {
  const qc = useQueryClient();
  const [actions, setActions] = useState<Partial<Record<ProcKey, RowAction>>>({});
  const mark = useCallback((keys: ProcKey[], a: RowAction) => setActions((x) => ({ ...x, ...Object.fromEntries(keys.map((k) => [k, a])) })), []);
  // Every entry point goes through `restart`: a process in here is not asked again.
  const inFlight = useRef(new Map<SupervisorTarget, Restart>());
  const supRef = useRef(sup);
  supRef.current = sup;

  const settle = useCallback(
    (r: Restart, key: SupervisorTarget, result: 'ok' | 'failed' | 'unseen') => {
      if (inFlight.current.get(key) !== r) return;
      inFlight.current.delete(key);
      r.result[key] = result === 'ok' ? 'ok' : 'failed';
      const at = appNow();
      const text = result === 'ok' ? i18next.t('diag:actions.restarted', { time: formatClock(at) }) : result === 'failed' ? i18next.t('diag:actions.restartFailedMark') : i18next.t('diag:actions.restartUnseen');
      mark([key], { kind: 'restart', phase: 'done', at, text });
      if (r.keys.some((k) => !r.result[k])) return;
      clearTimeout(r.timer);
      clearInterval(r.poll);
      const ok = r.keys.filter((k) => r.result[k] === 'ok');
      const bad = r.keys.filter((k) => r.result[k] !== 'ok');
      if (bad.length === 0) toast(r.target === 'all' ? i18next.t('diag:actions.restartedAll', { names: names(ok) }) : i18next.t('diag:actions.restartedNames', { names: names(ok) }), { severity: 'success' });
      else
        toast(ok.length ? i18next.t('diag:actions.restartedSome', { ok: names(ok), bad: names(bad) }) : i18next.t('diag:actions.notBack', { names: names(bad) }), {
          severity: 'danger',
          persistent: true,
        });
    },
    [mark, toast],
  );

  useEffect(() => {
    if (!sup) return;
    for (const [key, r] of [...inFlight.current]) {
      const s = sup[key], from = r.from[key];
      if (!s) continue;
      const kind = parseChild(s.state).kind;
      if (kind === 'running' && s.pid != null && s.pid !== from?.pid) settle(r, key, 'ok');
      else if ((kind === 'failed' || kind === 'portInUse') && s.state !== from?.state) settle(r, key, 'failed');
    }
  }, [sup, settle]);
  const mounted = useRef(true);
  useEffect(() => {
    const pending = inFlight.current;
    mounted.current = true;
    return () => {
      mounted.current = false;
      pending.forEach((r) => {
        clearTimeout(r.timer);
        clearInterval(r.poll);
      });
    };
  }, []);

  const restart = useCallback(
    (target: RestartTarget) => {
      const keys: SupervisorTarget[] = target === 'all' ? ['agentd', 'avatar'] : [target];
      const busy = keys.filter((k) => inFlight.current.has(k));
      if (busy.length > 0) return void toast(i18next.t('diag:actions.restarting', { names: names(busy) }));
      const r: Restart = { target, keys, from: Object.fromEntries(keys.map((k) => [k, supRef.current?.[k]])), result: {} };
      for (const k of keys) inFlight.current.set(k, r);
      mark(keys, { kind: 'restart', phase: 'busy', at: now });
      getBridge()
        .supervisor.restart(target)
        .then(() => {
          // The shell only dispatched it; the rows wait for supervisor.state.
          if (!mounted.current) return;
          const read = () => void qc.invalidateQueries({ queryKey: ['diag', 'supervisor'] }, { cancelRefetch: false });
          read();
          if (!keys.some((k) => inFlight.current.get(k) === r)) return;
          r.poll = setInterval(read, RESTART_POLL_MS);
          r.timer = setTimeout(() => keys.forEach((k) => settle(r, k, 'unseen')), RESTART_WAIT_MS);
        })
        .catch((e: unknown) => {
          for (const k of keys) if (inFlight.current.get(k) === r) inFlight.current.delete(k);
          mark(keys, { kind: 'restart', phase: 'done', at: now, text: i18next.t('diag:actions.restartFailedMark') });
          toast(i18next.t('diag:actions.restartFailed', { why: why(e) }), { severity: 'danger', persistent: true });
        });
    },
    [mark, now, toast, qc, settle],
  );

  /** The shell builds the report itself; it holds no conversation text. */
  const copyDiag = useCallback(() => {
    getBridge()
      .app.action('copy_diagnostics')
      .then(() => toast(i18next.t('diag:actions.copied')))
      .catch((e: unknown) => toast(i18next.t('diag:actions.copyFailed', { why: why(e) }), { severity: 'danger' }));
  }, [toast]);

  return { actions, restart, copyDiag };
}
