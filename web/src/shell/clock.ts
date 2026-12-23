import { useEffect, useState } from 'react';
import { appNow } from '../bridge/clock';
import { useDemo } from './demo';

/** The page clock, read again every `stepMs` while the window shows. */
export function useNow(stepMs = 60_000): number {
  const { still } = useDemo();
  const [now, setNow] = useState(appNow);
  useEffect(() => {
    if (still) return;
    // 0 under the shell; the fake bridge's clock goes on from its pinned time.
    const skew = appNow() - Date.now();
    let id: ReturnType<typeof setInterval> | undefined;
    const tick = () => setNow(Date.now() + skew);
    const sync = () => {
      clearInterval(id);
      if (document.hidden) return;
      tick();
      id = setInterval(tick, stepMs);
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', sync);
    };
  }, [still, stepMs]);
  return now;
}
