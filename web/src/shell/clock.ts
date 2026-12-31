import { useEffect, useState } from 'react';
import { appNow } from '../bridge/clock';
import { whileShown } from '../ui/whileShown';
import { useDemo } from './demo';

/** The page clock, read again every `stepMs` while the window shows. */
export function useNow(stepMs = 60_000): number {
  const { still } = useDemo();
  const [now, setNow] = useState(appNow);
  useEffect(() => {
    if (still) return;
    // 0 under the shell; the fake bridge's clock goes on from its pinned time.
    const skew = appNow() - Date.now();
    const tick = () => setNow(Date.now() + skew);
    tick();
    return whileShown(tick, stepMs);
  }, [still, stepMs]);
  return now;
}
