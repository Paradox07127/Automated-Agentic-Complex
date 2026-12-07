import { useEffect, useState } from 'react';
import { getBridge } from '../../bridge';
import type { RuntimeChildState, RuntimeSnapshot } from '../../bridge/runtimeSnapshot';
import { voiceShort } from '../../domain/voiceState';
import i18next from '../../i18n';
import { StatusLamp, StatusRow } from '../../ui/game';
import type { Box } from './geometry';

/** The shell's runtime snapshot, kept current; null until read, and on a host without app.runtime. */
function useRuntime(): RuntimeSnapshot | null {
  const [runtime, setRuntime] = useState<RuntimeSnapshot | null>(null);
  useEffect(() => {
    const bridge = getBridge();
    let live = true;
    bridge.app.runtime().then(
      (r) => live && setRuntime((prev) => prev ?? r),
      () => {},
    );
    const off = bridge.app.onRuntime(setRuntime);
    return () => {
      live = false;
      off();
    };
  }, []);
  return runtime;
}

/** The lamp's state for each component state: ✓ runs, □ waits, ■ failed, • idle. */
type Lamp = 'ok' | 'paused' | 'failed' | 'idle';

const PROCESS = {
  running: ['ok', 'common:status.running'],
  external: ['ok', 'home:status.process.external'],
  starting: ['idle', 'home:status.process.starting'],
  backoff: ['paused', 'home:status.process.backoff'],
  port_in_use: ['failed', 'home:status.process.portInUse'],
  failed: ['failed', 'home:status.process.failed'],
  stopped: ['idle', 'common:status.notRunning'],
} as const satisfies Record<RuntimeChildState, readonly [Lamp, string]>;

const processState = (state: RuntimeChildState): [Lamp, string] => [PROCESS[state][0], i18next.t(PROCESS[state][1])];

const TTS_LAMP: Record<RuntimeSnapshot['tts']['state'], Lamp> = { ready: 'ok', probing: 'idle', unknown: 'idle', cold: 'paused', unreachable: 'failed', off: 'idle' };

const tts = (t: RuntimeSnapshot['tts']): [Lamp, string] => [TTS_LAMP[t.state], voiceShort(t.state, t.reason)];

/** What the page's own reads of agentd say. */
export type Conn = 'loading' | 'failed' | 'refused' | 'lost' | 'stale' | 'ok';

const CONN = {
  loading: ['idle', 'common:status.loading'],
  failed: ['failed', 'home:status.conn.failed'],
  refused: ['failed', 'home:status.conn.refused'],
  lost: ['failed', 'home:status.conn.lost'],
  stale: ['failed', 'home:status.conn.stale'],
  ok: ['ok', 'common:status.connected'],
} as const satisfies Record<Conn, readonly [Lamp, string]>;

/** 后台: the process's state, unless it runs and the page's reads of it are not through. */
function backend(state: RuntimeChildState | undefined, conn: Conn): [Lamp, string] {
  if (state && state !== 'running' && state !== 'external') return processState(state);
  return conn !== 'ok' || !state ? [CONN[conn][0], i18next.t(CONN[conn][1])] : processState(state);
}

/** The components the shell runs, each with its state, across the top of the watch; without app.runtime, 后台 alone. */
export function Status({ box, conn }: { box: Box; conn: Conn }) {
  const rt = useRuntime();
  const rows: Array<[string, [Lamp, string]]> = [[i18next.t('home:status.backend'), backend(rt?.processes.agentd.state, conn)]];
  if (rt) rows.push([i18next.t('common:nav.operator'), processState(rt.processes.avatar.state)], [i18next.t('plugins:voice'), tts(rt.tts)]);
  return <StatusRow box={box} items={rows.map(([name, [tone, state]]) => ({ name, failed: tone === 'failed', state: <StatusLamp size="sm" state={tone} label={state} /> }))} />;
}
