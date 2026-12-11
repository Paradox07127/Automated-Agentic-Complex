import { useCallback, useEffect, useState } from 'react';
import { getBridge } from '../bridge';
import type { RuntimeSnapshot } from '../bridge/runtimeSnapshot';

/** The shell's runtime snapshot (`app.runtime`), kept current by `app.onRuntime`, and a read again on demand. Null until
 *  read; a host without app.runtime rejects it, and it stays null. */
export function useRuntimeSnapshot(): readonly [RuntimeSnapshot | null, () => void] {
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
  const reread = useCallback(() => void getBridge().app.runtime().then(setRuntime, () => {}), []);
  return [runtime, reread];
}
