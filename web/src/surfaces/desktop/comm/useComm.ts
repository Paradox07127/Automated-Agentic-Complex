import { useCallback, useEffect, useReducer, useRef } from 'react';
import { getBridge, type StreamEvent } from '../../../bridge';
import { type CommAction, commReducer, INITIAL } from './commReducer';

/** The bars from `/feed` `turn_accepted`, `agent_run`, `line` and `conversation` deleted events, with exact-deadline phase transitions. */
export function useComm(still: boolean) {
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
      const data = () => JSON.parse(e.data);
      switch (e.event) {
        case 'reset':
        case 'gap':
          return lost();
        case 'line':
          return dispatch({ type: 'line', line: data() });
        case 'turn_accepted': {
          const d = data();
          if (d.quiet) return;
          return dispatch({ type: 'accepted', id: d.line_id, side: d.side, plugin: d.plugin, conversation: d.conversation_id });
        }
        case 'agent_run': {
          const d = data();
          if (d.phase === 'waiting_user' && d.work_kind === 'foreground') dispatch({ type: 'asking', id: d.run_id });
          if (d.phase === 'reconnecting' || d.phase === 'reconnected') dispatch({ type: 'network', id: d.run_id, offline: d.phase === 'reconnecting' });
          return;
        }
        case 'conversation': {
          const d = data();
          if (d.action === 'deleted' && typeof d.conversation_id === 'string') dispatch({ type: 'deleted', conversation: d.conversation_id });
          if (d.action === 'cleared') dispatch({ type: 'deleted', conversation: null, cursor: e.id });
        }
      }
    };
    return getBridge().feed.subscribe(onEvent, lost);
  }, [dispatch]);

  const timed = state.bars.filter((b) => b.phase === 'fading' || !b.held);
  const nextMs = timed.reduce((min, b) => Math.min(min, Math.max(1, b.left)), Number.POSITIVE_INFINITY);

  // Re-armed on every change: the clocks already stand at the time of the change, so nothing is lost.
  useEffect(() => {
    if (still || !Number.isFinite(nextMs)) return;
    const t = setTimeout(advance, nextMs);
    return () => clearTimeout(t);
  }, [still, nextMs, state.bars, advance]);

  return [state, dispatch] as const;
}
