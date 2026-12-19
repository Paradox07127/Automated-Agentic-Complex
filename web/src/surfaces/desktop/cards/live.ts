// What changes at the table without a key press: agentd's steps of its own (a choice timed out, her lone turn) and the
// seconds left of the user's choice and of the shop.
import { useEffect, useRef, useState } from 'react';
import { getBridge } from '../../../bridge';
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

/** Whole seconds left of the user's choice in `game` (of the shop with `shop_left_s`, of the round's summary with
 *  `settle_left_s`), counted down from when this snapshot came; null without one. */
export function useCountdown(
  game: WireGame | null | undefined,
  field: 'choice_left_s' | 'shop_left_s' | 'settle_left_s' = 'choice_left_s',
): number | null {
  const [left, setLeft] = useState<number | null>(null);
  useEffect(() => {
    const total = game?.[field];
    if (total == null) {
      setLeft(null);
      return;
    }
    const end = performance.now() + total * 1000;
    const tick = () => setLeft(Math.max(0, Math.ceil((end - performance.now()) / 1000)));
    tick();
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
  }, [game, field]);
  return left;
}
