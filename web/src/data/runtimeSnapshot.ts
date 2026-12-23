import { useCallback, useEffect, useState } from 'react';
import { getBridge } from '../bridge';
import type { RuntimeSnapshot } from '../bridge/runtimeSnapshot';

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
