import { useCallback, useEffect, useState } from 'react';
import { getBridge } from '../bridge';
import type { RuntimeSnapshot } from '../bridge/runtimeSnapshot';

/** Whether the shell still brings agentd back by itself; false once it could not. */
export function useBackendRecovering(): boolean {
  const [rt] = useRuntimeSnapshot();
  const state = rt?.processes.agentd.state;
  return !rt?.config_error && state !== 'failed' && state !== 'port_in_use';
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
