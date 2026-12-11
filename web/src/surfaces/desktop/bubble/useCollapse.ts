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
 */
export function useCollapse(target: CollapseTarget | null, still: boolean, paused: boolean) {
  const [run, setRun] = useState(0);
  const [collapsedToken, setCollapsedToken] = useState<string | null>(null);
  const token = target ? `${target.key}#${run}` : null;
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

  useEffect(() => {
    setCollapsedToken((prev) => (prev === token ? prev : null));
  }, [token]);

  useEffect(() => {
    if (!token || collapsed || still || paused) return;
    if (slot.current.token !== token) {
      slot.current = { token, ms: stay, total: stay, resumes: 0 };
    }
    const cur = slot.current;
    const start = Date.now();
    const t = setTimeout(() => setCollapsedToken(token), cur.ms);
    return () => {
      clearTimeout(t);
      cur.ms = Math.max(RESUME_MS, cur.ms - (Date.now() - start));
      cur.resumes += 1;
    };
  }, [token, text, stay, collapsed, still, paused]);

  const timer: CollapseTimer | null =
    token && !collapsed ? { key: `${token}:${slot.current.resumes}`, ms: slot.current.ms, total: slot.current.total, paused } : null;

  return {
    collapsed,
    timer,
    expand: () => {
      setCollapsedToken(null);
      setRun((r) => r + 1);
    },
  };
}
