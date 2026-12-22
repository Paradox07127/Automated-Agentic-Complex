import { useCallback, useEffect, useReducer, useRef } from 'react';
import { getBridge, type StreamEvent } from '../../../bridge';
import { playDemo, type CommDemo } from './commDemo';
import { type CommAction, commReducer, INITIAL, parseAccepted, parseAsking, parseDeleted, parseLine } from './commReducer';

/** The bars from `/feed` `turn_accepted`, `agent_run` waiting_user, `line` and `conversation` deleted events (or a demo script), with exact-deadline phase transitions. */
export function useComm(demo: CommDemo | null, still: boolean) {
  const [state, apply] = useReducer(commReducer, INITIAL);
  // Every action first moves the bars' clocks to now, so a word that starts a clock over counts from when it came.
  const at = useRef(Date.now());
  const advance = useCallback(() => {
    const now = Date.now();
    const dt = now - at.current;
    at.current = now;
    if (dt > 0 && !still) apply({ type: 'tick', dt });
  }, [still]);
  const dispatch = useCallback((a: CommAction) => {
    advance();
    apply(a);
  }, [advance]);

  useEffect(() => {
    const lost = () => dispatch({ type: 'lost' });
    const onEvent = (e: StreamEvent) => {
      if (e.event === 'reset' || e.event === 'gap') return lost();
      if (e.event === 'turn_accepted') {
        const turn = parseAccepted(e.data);
        if (turn) dispatch({ type: 'accepted', ...turn });
        return;
      }
      if (e.event === 'agent_run') {
        const id = parseAsking(e.data);
        if (id) dispatch({ type: 'asking', id });
        return;
      }
      if (e.event === 'conversation') {
        const conversation = parseDeleted(e.data);
        if (conversation) dispatch({ type: 'deleted', conversation });
        return;
      }
      if (e.event !== 'line') return;
      const line = parseLine(e.data);
      if (line) dispatch({ type: 'line', line });
    };
    if (demo) return playDemo(demo, still, onEvent);
    return getBridge().feed.subscribe(onEvent, lost);
  }, [demo, still, dispatch]);

  const timed = state.bars.filter((b) => b.phase === 'fading' || !b.held);
  const nextMs = timed.reduce((min, b) => Math.min(min, Math.max(1, b.left)), Number.POSITIVE_INFINITY);
  const bars = state.bars;

  // Re-armed on every change: the clocks already stand at the time of the change, so nothing is lost.
  useEffect(() => {
    if (still || !Number.isFinite(nextMs)) return;
    const t = setTimeout(advance, nextMs);
    return () => clearTimeout(t);
  }, [still, nextMs, bars, advance]);

  return [state, dispatch] as const;
}
