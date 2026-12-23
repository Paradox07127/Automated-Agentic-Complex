import { useCallback, useEffect, useState } from 'react';
import { getBridge } from '../bridge';
import type { RuntimeSnapshot } from '../bridge/runtimeSnapshot';

/** An agentd that runs and gives no answer for this long hangs: the shell restarts only one that ended. */
const HANGS_MS = 30_000;

/** Whether the shell still brings agentd back by itself; false once it could not. `down`: agentd gives no answer now. */
export function useBackendRecovering(down: boolean): boolean {
  const [rt] = useRuntimeSnapshot();
  const state = rt?.processes.agentd.state;
  const mute = down && state === 'running';
  const [hangs, setHangs] = useState(false);
  useEffect(() => {
    if (!mute) return;
    const id = setTimeout(() => setHangs(true), HANGS_MS);
    return () => {
      clearTimeout(id);
      setHangs(false);
    };
  }, [mute]);
  return !rt?.config_error && state !== 'failed' && state !== 'port_in_use' && !hangs;
}

/** The shell's runtime snapshot, null until read, and a read of it on demand. */
export function useRuntimeSnapshot(): readonly [RuntimeSnapshot | null, () => void] {
  const [runtime, setRuntime] = useState<RuntimeSnapshot | null>(null);
  useEffect(() => {
    getBridge().app.runtime().then((r) => setRuntime((pushed) => pushed ?? r), () => {});
    return getBridge().app.onRuntime(setRuntime);
  }, []);
  const reread = useCallback(() => void getBridge().app.runtime().then(setRuntime, () => {}), []);
  return [runtime, reread];
}
