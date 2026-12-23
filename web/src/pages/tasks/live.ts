import { useEffect, useState } from 'react';
import { appNow } from '../../bridge/clock';

/** Wall clock, re-read every 30 s while the window shows; the fake bridge freezes it at the fixtures' NOW. */
export function useClock(): number {
  const [now, setNow] = useState(appNow);
  useEffect(() => {
    if (!window.agenticComplex) return;
    let id: ReturnType<typeof setInterval> | undefined;
    const sync = () => {
      clearInterval(id);
      if (document.hidden) return;
      setNow(Date.now());
      id = setInterval(() => setNow(Date.now()), 30_000);
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', sync);
    };
  }, []);
  return now;
}
