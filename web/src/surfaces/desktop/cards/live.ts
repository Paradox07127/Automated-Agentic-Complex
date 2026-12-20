// What changes at the table without a key press: agentd's steps of its own (a choice timed out, her lone turn).
import { useEffect, useRef } from 'react';
import { getBridge } from '../../../bridge';
import { TABLE_EVENT } from './api';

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
