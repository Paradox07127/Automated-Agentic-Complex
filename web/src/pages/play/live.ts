// What changes at the table without a key press: agentd's steps of its own (a choice timed out, her lone turn) and the
// seconds left of the user's choice.
import { useEffect, useRef, useState } from 'react';
import { getBridge } from '../../bridge';
import { TABLE_EVENT, type WireGame } from './api';

/** Calls `changed` at each /feed `blackjack` event and when the feed lost events, for the table to be read again. */
export function useTableChanges(changed: () => void): void {
  const latest = useRef(changed);
  useEffect(() => {
    latest.current = changed;
  });
  useEffect(
    () =>
      getBridge().feed.subscribe(
        (e) => {
          if (e.event === TABLE_EVENT) latest.current();
        },
        () => latest.current(),
      ),
    [],
  );
}

/** Whole seconds left of the user's choice in `game`, counted down from when this snapshot came; null without a choice. */
export function useCountdown(game: WireGame | null | undefined): number | null {
  const [left, setLeft] = useState<number | null>(null);
  useEffect(() => {
    const total = game?.choice_left_s;
    if (total == null) {
      setLeft(null);
      return;
    }
    const end = performance.now() + total * 1000;
    const tick = () => setLeft(Math.max(0, Math.ceil((end - performance.now()) / 1000)));
    tick();
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
  }, [game]);
  return left;
}
