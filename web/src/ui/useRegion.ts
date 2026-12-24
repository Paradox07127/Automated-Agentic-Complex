import { useEffect, useState } from 'react';
import { useKeptError } from '../data/keptError';
import { bridgeFailure, canReadAgain, failureText, shellReason, type CallErrorShape } from '../domain/errorText';
import i18next from '../i18n';
import { usePageIssue, usePageOffline } from './PageIssues';

export interface RegionSource<T> {
  status: 'pending' | 'error' | 'success';
  data: T | undefined;
  error?: unknown;
  errorUpdateCount?: number;
  isFetching?: boolean;
  /** When the data shown was read (epoch ms). */
  dataUpdatedAt?: number;
  refetch?: () => unknown;
}

/**
 * The region placeholder states. `wait`: the first 300 ms of a first load, nothing drawn yet;
 * `stale`: a read failed but older data is shown; `offline`: the page says agentd is gone, data is the last read or none.
 */
type RegionState = 'wait' | 'loading' | 'slow' | 'ok' | 'refreshing' | 'empty' | 'stale' | 'offline' | 'failed';

export interface RegionOptions<T> {
  isEmpty?: ((d: T) => boolean) | undefined;
  onRetry?: (() => unknown) | undefined;
  /** The shell answers it, with agentd or without. */
  shell?: boolean | undefined;
  /** The words for a failure. */
  reasonText?: ((e: unknown) => string) | undefined;
}

interface RegionView<T> {
  state: RegionState;
  data: T | undefined;
  reason: string;
  /** Reads again; only after a failure that a new read can change. */
  retry: (() => unknown) | undefined;
  /** Time of the data shown (epoch ms). */
  at: number | undefined;
  /** When a slow read began (epoch ms). */
  since: number;
  /** The page's top says what is wrong. */
  told: boolean;
}

const SKELETON_AFTER_MS = 300;
const SLOW_AFTER_MS = 8000;

const emptyList = (d: unknown) => Array.isArray(d) && d.length === 0;

/** Error text for the user: an agentd call's sentence for its code or status, a shell op's for its code, another Error's message, or a plain string. */
export function reasonOf(error: unknown): string {
  // An agentd call's message is its raw detail, code or `HTTP <status>`.
  if (error instanceof Error && error.name === 'AgentdCallError') return failureText(error as unknown as CallErrorShape).text;
  if (bridgeFailure(error).code) return shellReason(error);
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  return i18next.t('ui:region.unknownReason');
}

/** Maps the read of `what` to one RegionState and tells the page's top of a failure, a long wait, and data that agentd left behind. */
export function useRegion<T>(source: RegionSource<T>, what: string, { isEmpty = emptyList, onRetry, shell = false, reasonText = reasonOf }: RegionOptions<T> = {}): RegionView<T> {
  const q = useKeptError(source);
  const offline = usePageOffline() && !shell;
  const { code } = bridgeFailure(q.error);
  const error = q.status === 'error';
  // The read met no agentd and agentd is back: it runs again by itself.
  const returning = error && !shell && code === 'offline';
  const waiting = !offline && (returning || q.status === 'pending');
  const step = useWaited(waiting, source.isFetching !== false);
  const failed = error && !(returning && (step.n < 2 || source.isFetching));
  const slow = waiting && step.n === 2 && !failed;
  const again = onRetry ?? q.refetch;
  const view = {
    data: q.data,
    reason: reasonText(q.error),
    retry: again && canReadAgain(q.error) ? () => again() : undefined,
    at: q.dataUpdatedAt || undefined,
    since: step.since,
  };
  const { reason, retry, at, since } = view;
  // A read whose plug-in is off has nothing to list.
  const told = usePageIssue(offline ? { what, at } : failed && code !== 'plugin_off' ? { what, reason, at, retry, shell } : slow ? { what, since, shell } : null);
  const state = (): RegionState => {
    if (offline) return 'offline';
    if (q.data === undefined) return failed ? 'failed' : slow ? 'slow' : step.n === 0 ? 'wait' : 'loading';
    if (failed) return 'stale';
    if (isEmpty(q.data)) return 'empty';
    return source.isFetching ? 'refreshing' : 'ok';
  };
  return { ...view, state: state(), told: told || offline };
}

/** How long it has been `waiting`: `n` 0 under 300 ms, 1 under 8 s, 2 after; one that is not `reading` never gets to 2. */
function useWaited(waiting: boolean, reading: boolean) {
  const [step, setStep] = useState({ n: 0, since: 0 });
  useEffect(() => {
    if (!waiting) return;
    const since = Date.now();
    const timers = [setTimeout(() => setStep({ n: 1, since }), SKELETON_AFTER_MS)];
    if (reading) timers.push(setTimeout(() => setStep({ n: 2, since }), SLOW_AFTER_MS));
    return () => {
      timers.forEach(clearTimeout);
      setStep({ n: 0, since: 0 });
    };
  }, [waiting, reading]);
  return step;
}
