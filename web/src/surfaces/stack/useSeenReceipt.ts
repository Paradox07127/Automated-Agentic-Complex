import { useEffect, useRef, useState } from 'react';
import { AgentdCallError, call, seg } from '../../bridge/agentd';

const visible = () => document.visibilityState === 'visible';

// A merged reminder can include several firings. A new revision of the same id needs its own receipt.
export function useSeenReceipt(due: Record<string, number> | undefined, shown: boolean) {
  const [onScreen, setOnScreen] = useState(visible);
  useEffect(() => {
    const update = () => setOnScreen(visible());
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);

  const sent = useRef(new Map<string, number>());
  const key = JSON.stringify(due ?? {});
  useEffect(() => {
    const current: Record<string, number> = JSON.parse(key);
    for (const [id, revision] of sent.current) if (current[id] !== revision) sent.current.delete(id);
    if (!shown || !onScreen || !Object.keys(current).length) return;

    let live = true;
    const inFlight = new Set<string>();
    let timer: number | undefined;
    let delay = 1000;
    const send = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = undefined;
      for (const [id, revision] of Object.entries(current)) {
        if (sent.current.get(id) === revision || inFlight.has(id)) continue;
        inFlight.add(id);
        const done = () => {
          if (live) sent.current.set(id, revision);
          inFlight.delete(id);
        };
        void call('POST', '/commitments/' + seg(id) + '/seen', { revision }).then(done, (error: unknown) => {
          if (error instanceof AgentdCallError && error.status >= 400 && error.status < 500) return done();
          inFlight.delete(id);
          if (!live || timer !== undefined) return;
          timer = window.setTimeout(send, delay);
          delay = Math.min(delay * 2, 30_000);
        });
      }
    };
    send();
    window.addEventListener('online', send);
    return () => {
      live = false;
      if (timer !== undefined) window.clearTimeout(timer);
      window.removeEventListener('online', send);
    };
  }, [key, shown, onScreen]);
}
