import { useCallback, useEffect, useRef, useState } from 'react';
import { getBridge } from '../../bridge';
import { AgentdCallError, BRIDGE_REFUSED } from '../../bridge/agentd';
import { readDiagState } from '../../data/diag';
import type { WireDiagState } from '../../domain';
import i18next from '../../i18n';
import { toast } from '../../shell/toast';
import { diagView } from '../settings/diag';

export type GuideBackendStatus = 'checking' | 'ready' | 'offline' | 'diagnosticsError' | 'refused' | 'restarting' | 'restartPending';

const POLL_MS = 1000;
const CONNECT_LIMIT_MS = 10_000;
const RESTART_LIMIT_MS = 60_000;

export const backendReachable = (status: GuideBackendStatus) => status === 'ready' || status === 'diagnosticsError';

function failedCheck(error: unknown): GuideBackendStatus {
  const code = error != null && typeof error === 'object' && 'code' in error ? error.code : undefined;
  if (error instanceof AgentdCallError) {
    if (error.status === 0 && (code === 'offline' || code === 'timeout')) return 'offline';
    if (error.status === 401 || error.status === 403) return 'refused';
  }
  if (typeof code === 'string' && (code === 'unauthorized' || code === 'op_not_allowed' || BRIDGE_REFUSED.has(code))) return 'refused';
  return 'diagnosticsError';
}

/** The onboarding surface has no feed connection; it polls diagnostics, again at each change of agentd's process the shell reports
 *  (the first imported character restarts it). */
export function useGuideBackend(mockOffline: boolean, onReachable: (refreshAccount: boolean) => void) {
  const [status, setStatus] = useState<GuideBackendStatus>('checking');
  const [diag, setDiag] = useState<WireDiagState | null>(null);
  const statusNow = useRef<GuideBackendStatus>('checking');
  const mounted = useRef(false);
  const generation = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  const restartFrom = useRef<number | null | undefined>(undefined);

  const cancel = useCallback(() => {
    generation.current += 1;
    window.clearTimeout(timer.current);
  }, []);

  const run = useCallback((before?: number | null, refreshAccount = false) => {
    if (!mounted.current) return;
    cancel();
    const current = generation.current;
    const restarting = before !== undefined;
    restartFrom.current = before;
    const ends = Date.now() + (restarting ? RESTART_LIMIT_MS : CONNECT_LIMIT_MS);
    const publish = (next: GuideBackendStatus) => {
      statusNow.current = next;
      setStatus(next);
    };
    if (mockOffline) {
      publish('offline');
      return;
    }
    const poll = async () => {
      const result = await readDiagState().then(
        (value) => ({ status: 'ready' as const, diag: value }),
        (error: unknown) => ({ status: failedCheck(error), diag: null }),
      );
      if (current !== generation.current) return;
      if (restarting) {
        const started = diagView(result.diag).agentdStartedAt;
        if (started == null || started === before) {
          if (Date.now() < ends) timer.current = window.setTimeout(poll, POLL_MS);
          else {
            publish('restartPending');
            toast(i18next.t('onboarding:backend.notRestarted'), { severity: 'warning', persistent: true });
          }
          return;
        }
        restartFrom.current = undefined;
      }

      const wasReachable = backendReachable(statusNow.current);
      // The same diagnostics keep their object, so nothing built on them draws again.
      if (result.diag) setDiag((was) => (was && JSON.stringify(was) === JSON.stringify(result.diag) ? was : result.diag));
      publish(result.status);
      if (backendReachable(result.status)) onReachable(refreshAccount || !wasReachable);
      if (result.status === 'offline' && Date.now() < ends) timer.current = window.setTimeout(poll, POLL_MS);
    };

    if (restarting) {
      publish('restarting');
      timer.current = window.setTimeout(poll, POLL_MS);
    } else void poll();
  }, [cancel, mockOffline, onReachable]);

  useEffect(() => {
    mounted.current = true;
    run();
    return () => {
      mounted.current = false;
      cancel();
    };
  }, [run, cancel]);

  const refresh = useCallback(() => {
    if (restartFrom.current === undefined) run();
  }, [run]);
  const retry = useCallback(() => {
    if (statusNow.current !== 'restarting') run(restartFrom.current, true);
  }, [run]);
  const waitForRestart = useCallback((before: number | null) => run(before), [run]);

  const agentd = useRef<string | null>(null);
  useEffect(
    () =>
      getBridge().app.onRuntime((s) => {
        const p = s.processes.agentd;
        const now = `${p.state}:${p.pid}`;
        if (agentd.current !== null && agentd.current !== now) refresh();
        agentd.current = now;
      }),
    [refresh],
  );

  return { status, diag, refresh, retry, waitForRestart };
}
