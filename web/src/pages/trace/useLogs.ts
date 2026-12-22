// The 日志 tab's lines: each source's tail once, then what was written since every POLL_MS while `poll` is on. Each line
// gets a sequence number in arrival order; a paused view shows the lines up to the one it paused at.
import { useCallback, useEffect, useRef, useState } from 'react';
import { getBridge } from '../../bridge';
import { shellPlatform } from '../../bridge/platformText';
import type { LogSourceInfo } from '../../bridge/logs';
import { bridgeFailure } from '../../domain/errorText';
import type { LogLevel, LogLine, LogSourceId } from '../../../../protocol/ui-bridge/shell.mts';
import i18next from '../../i18n';

const LOG_IDS: LogSourceId[] = ['agentd', 'companion', 'avatar', 'helper', 'services', 'voice', 'voiceText', 'ui', 'motion'];
/** The sources this system has: the Windows renderer writes no motion journal. */
export const logIds = (platform = shellPlatform()) => LOG_IDS.filter((id) => id !== 'motion' || platform !== 'windows');
export const logName = (id: LogSourceId) => i18next.t(`trace:logs.source.${id}`);
export const levelName = (l: LogLevel) => i18next.t(`trace:logs.level.${l}`);

const POLL_MS = 1500;
/** Lines kept, newest; older ones drop off the front. */
const KEEP = 3000;
/** Polls in a row that fail before the view says the logs can't be read. */
const FAILS_SHOWN = 3;

export type Seq = LogLine & { seq: number; key: string };

export interface Logs {
  status: 'loading' | 'ok' | 'missing' | 'error';
  error: string | null;
  sources: LogSourceInfo[];
  dirs: { support: string; web: string } | null;
  lines: Seq[];
  /** The last sequence number given out. */
  last: number;
  /** Sources whose tail did not reach back to the file's start. */
  truncated: ReadonlySet<LogSourceId>;
  retry: () => void;
}

const codeOf = (e: unknown) => (e as { code?: string } | null)?.code;

export function useLogs(enabled: boolean, poll: boolean): Logs {
  const [state, setState] = useState<Omit<Logs, 'retry'>>({ status: 'loading', error: null, sources: [], dirs: null, lines: [], last: 0, truncated: new Set() });
  const cursor = useRef<Partial<Record<LogSourceId, number>> | null>(null);
  const seq = useRef(0);
  const [round, setRound] = useState(0);
  const [visible, setVisible] = useState(() => !document.hidden);
  const loadedRound = useRef<number | null>(null);
  const polled = useRef(false);
  const pending = useRef(false);
  const failures = useRef(0);
  const active = enabled && visible;

  // Keyed by arrival: a rotated file is read again from offset 0 while its old lines are still kept.
  const add = useCallback((got: LogLine[]) => got.map((l): Seq => { seq.current += 1; return { ...l, seq: seq.current, key: `${l.source}:${seq.current}` }; }), []);

  useEffect(() => {
    const sync = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', sync);
    sync();
    return () => document.removeEventListener('visibilitychange', sync);
  }, []);

  useEffect(() => {
    if (!active || loadedRound.current === round) return;
    let live = true;
    const bridge = getBridge();
    cursor.current = null;
    // Only a `failed` detail is a sentence the shell wrote for the user; anything else falls back to the view's own words.
    const fail = (e: unknown) => live && setState((s) => ({ ...s, status: codeOf(e) === 'not_implemented' ? 'missing' : 'error', error: codeOf(e) === 'failed' ? bridgeFailure(e).detail : null }));
    void Promise.all([bridge.logs.sources(), ...logIds().map((id) => bridge.logs.read({ sources: [id] }))])
      .then(([info, ...reads]) => {
        if (!live) return;
        loadedRound.current = round;
        cursor.current = Object.assign({}, ...reads.map((r) => r.cursor));
        const lines = reads.flatMap((r) => r.lines).sort((a, b) => (a.at ?? -Infinity) - (b.at ?? -Infinity));
        const tagged = add(lines).slice(-KEEP);
        setState({ status: 'ok', error: null, sources: info.sources, dirs: info.dirs, lines: tagged, last: seq.current, truncated: new Set(reads.flatMap((r) => r.truncated)) });
      })
      .catch(fail);
    return () => {
      live = false;
    };
  }, [active, round, add]);

  useEffect(() => {
    if (!active || !poll || state.status !== 'ok') return;
    let live = true;
    const bridge = getBridge();
    failures.current = 0;
    const tick = async () => {
      if (pending.current || !cursor.current) return;
      pending.current = true;
      try {
        const r = await bridge.logs.read({ sources: logIds(), after: cursor.current, includeSources: true });
        if (!live) return;
        cursor.current = { ...cursor.current, ...r.cursor };
        const fresh = add(r.lines);
        const lastSeq = seq.current;
        setState((s) => {
          const changed = r.sources && (r.sources.length !== s.sources.length || r.sources.some((source, i) => {
            const last = s.sources[i];
            return last?.id !== source.id || last.bytes !== source.bytes || last.mtime !== source.mtime || last.exists !== source.exists;
          }));
          const sources = changed ? r.sources ?? s.sources : s.sources;
          if (!fresh.length && sources === s.sources && !r.truncated.length) return s;
          return { ...s, sources, lines: fresh.length ? [...s.lines, ...fresh].slice(-KEEP) : s.lines, last: lastSeq,
            truncated: r.truncated.length ? new Set([...s.truncated, ...r.truncated]) : s.truncated };
        });
        failures.current = 0;
      } catch {
        // One miss is asked again at the next tick; repeated misses show as a host that does not answer, with its retry.
        failures.current += 1;
        if (live && failures.current >= FAILS_SHOWN) setState((s) => ({ ...s, status: 'error', error: null }));
      } finally {
        pending.current = false;
      }
    };
    if (polled.current) void tick(); // Re-entering the tab or showing the window catches up immediately.
    polled.current = true;
    const id = setInterval(() => void tick(), POLL_MS);
    return () => {
      live = false;
      clearInterval(id);
    };
  }, [active, poll, state.status, add]);

  const retry = useCallback(() => {
    setState((s) => ({ ...s, status: 'loading' }));
    setRound((n) => n + 1);
  }, []);
  return { ...state, retry };
}
