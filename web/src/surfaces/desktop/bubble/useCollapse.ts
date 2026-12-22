import { useEffect, useRef, useState } from 'react';

/** A line or thought paused past its time gets at least this long once resumed. */
const RESUME_MS = 1500;

export interface CollapseTarget {
  key: string;
  text: string;
  /** How long it stays. */
  ms: number;
}

export interface CollapseTimer {
  key: string;
  ms: number;
  total: number;
  paused: boolean;
}

/**
 * Counts down the time the bubble's content stays (`ms`) and puts it away at zero.
 * Pauses while hovered or while quick input is open; after a pause at least `RESUME_MS` remain.
 * While `voicing` (her voice says it) it does not run, and it starts over from `ms` once her voice is done.
 * At zero it runs `keep` first: a promise it returns puts away once it resolves, and starts over from `ms` if it rejects.
 */
export function useCollapse(target: CollapseTarget | null, still: boolean, paused: boolean, voicing = false, keep?: () => Promise<unknown> | undefined) {
  const [collapsedToken, setCollapsedToken] = useState<string | null>(null);
  const [retries, setRetries] = useState(0);
  const keepRef = useRef(keep);
  keepRef.current = keep;
  const token = target?.key ?? null;
  const text = target?.text ?? '';
  // No target, no slot: its 0 is never counted down.
  const stay = target?.ms ?? 0;
  const collapsed = token != null && collapsedToken === token;

  const slot = useRef<{ token: string; ms: number; total: number; resumes: number }>({ token: '', ms: 0, total: 0, resumes: 0 });
  if (!token) {
    slot.current = { token: '', ms: 0, total: 0, resumes: 0 };
  } else if (slot.current.token !== token) {
    slot.current = { token, ms: stay, total: stay, resumes: 0 };
  }
  if (token && voicing) slot.current.ms = slot.current.total;

  useEffect(() => {
    setCollapsedToken((prev) => (prev === token ? prev : null));
  }, [token]);

  useEffect(() => {
    // Again after the last run's cleanup, which took the time run so far off the same slot.
    if (token && voicing) slot.current.ms = slot.current.total;
    if (!token || collapsed || still || paused || voicing) return;
    const cur = slot.current;
    const start = Date.now();
    let live = true;
    let restart = false;
    const t = setTimeout(() => {
      const kept = keepRef.current?.();
      if (!kept) return setCollapsedToken(token);
      void kept.then(
        () => {
          if (live) setCollapsedToken(token);
        },
        () => {
          if (!live) return;
          restart = true;
          setRetries((n) => n + 1);
        },
      );
    }, cur.ms);
    return () => {
      live = false;
      clearTimeout(t);
      cur.ms = restart ? cur.total : Math.max(RESUME_MS, cur.ms - (Date.now() - start));
      cur.resumes += 1;
    };
  }, [token, text, stay, collapsed, still, paused, voicing, retries]);

  const timer: CollapseTimer | null =
    token && !collapsed ? { key: `${token}:${slot.current.resumes}`, ms: slot.current.ms, total: slot.current.total, paused: paused || voicing } : null;

  return { collapsed, timer };
}
