import { useCallback, useEffect, useRef, useState } from 'react';
import { BRIDGE_REFUSED, type AgentdCallError } from '../../bridge/agentd';
import { useDiagState } from '../../data/diag';
import { useKeptError } from '../../data/keptError';
import { useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import i18next from '../../i18n';
import { toast } from '../../shell/toast';
import { diagView } from '../settings/diag';
import { RESTART_WAIT_MS } from '../../../../protocol/ui-bridge/shell.mts';

export type GuideBackendStatus = 'checking' | 'ready' | 'offline' | 'diagnosticsError' | 'refused' | 'restarting' | 'restartPending';

const POLL_MS = 1000;
const CONNECT_LIMIT_MS = 10_000;

export const backendReachable = (status: GuideBackendStatus) => status === 'ready' || status === 'diagnosticsError';

/** Another agentd than the one that started at `before` answers. */
const replaced = (startedAt: number | null, before: number | null) => startedAt !== null && startedAt !== before;

/** `error`: agentd's or the bridge's, which has no status. */
function failedCheck(error: unknown): GuideBackendStatus {
  const { status, code = '' } = error as Partial<AgentdCallError>;
  if (status === 0 && (code === 'offline' || code === 'timeout')) return 'offline';
  return status === 401 || status === 403 || code === 'op_not_allowed' || BRIDGE_REFUSED.has(code) ? 'refused' : 'diagnosticsError';
}

/** The onboarding surface has no feed connection; it polls diagnostics while agentd is away or restarts, and reads them again at each
 *  change of its process the shell reports (the first imported character restarts it). */
export function useGuideBackend() {
  /** The start time of the agentd a restart replaces; `late` once none came in its place in time, or it could not start. */
  const [restart, setRestart] = useState<{ before: number | null; late: boolean } | null>(null);
  const connectUntil = useRef(Date.now() + CONNECT_LIMIT_MS);
  const q = useKeptError(useDiagState({
    staleTime: 0, refetchOnWindowFocus: false, refetchIntervalInBackground: true,
    refetchInterval: ({ state: { data, error } }) => {
      const waits = restart ? !restart.late && !replaced(diagView(data ?? null).agentdStartedAt, restart.before)
        : error !== null && failedCheck(error) === 'offline' && Date.now() < connectUntil.current;
      return waits && POLL_MS;
    },
  }));
  const { refetch } = q;
  const startedAt = diagView(q.data ?? null).agentdStartedAt;
  const waiting = restart !== null && !replaced(startedAt, restart.before);
  const status = waiting ? (restart.late ? 'restartPending' : 'restarting') : q.error ? failedCheck(q.error) : q.data ? 'ready' : 'checking';

  useEffect(() => {
    if (!restart) return;
    if (!waiting) return setRestart(null);
    if (restart.late) return void toast(i18next.t('onboarding:backend.notRestarted'), { severity: 'warning' });
    const t = window.setTimeout(() => setRestart({ ...restart, late: true }), RESTART_WAIT_MS);
    return () => window.clearTimeout(t);
  }, [restart, waiting]);

  const refresh = useCallback(() => {
    connectUntil.current = Date.now() + CONNECT_LIMIT_MS;
    void refetch();
  }, [refetch]);
  const waitForRestart = useCallback(() => setRestart((r) => ({ before: r ? r.before : startedAt, late: false })), [startedAt]);
  const retry = restart?.late ? waitForRestart : refresh;

  const agentd = useRuntimeSnapshot()?.processes.agentd;
  const process = agentd && `${agentd.state}:${agentd.pid}`;
  const failed = agentd?.state === 'failed';
  const was = useRef(process);
  useEffect(() => {
    if (was.current !== undefined && was.current !== process) {
      refresh();
      if (failed) setRestart((r) => r && { ...r, late: true });
    }
    was.current = process;
  }, [process, failed, refresh]);

  return { status, diag: q.data ?? null, refresh, retry, waitForRestart };
}
