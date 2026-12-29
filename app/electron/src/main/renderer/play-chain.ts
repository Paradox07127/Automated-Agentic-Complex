import { randomUUID } from 'node:crypto';
import type { ActionPlayed } from '../../common/c3.ts';
import { type HostLink, LINK_TIMING } from './link.ts';

type ChainEnd = { kind: 'unsent' | 'timeout' | 'lost' } | { kind: 'refused'; reason: string } | { kind: 'played'; played: ActionPlayed };

/** Plays the chain and waits for its first report, an ack error or a lost link, at most LINK_TIMING.playStart. */
export function playChain(link: Pick<HostLink, 'on' | 'playChain'>, character: string, start: string, speed: number): Promise<ChainEnd> {
  const playId = randomUUID();
  return new Promise((resolve) => {
    const end = (e: ChainEnd) => {
      clearTimeout(timer);
      off();
      resolve(e);
    };
    const timer = setTimeout(() => end({ kind: 'timeout' }), LINK_TIMING.playStart * 1000);
    const off = link.on((e) => {
      if (e.kind === 'lost') end({ kind: 'lost' });
      if (e.kind !== 'message' || e.message.type !== 'action_played' || e.message.play_id !== playId) return;
      end({ kind: 'played', played: e.message as ActionPlayed });
    });
    if (!link.playChain(playId, character, start, speed, (r) => { if (!r.ok) end({ kind: 'refused', reason: r.reason }); })) end({ kind: 'unsent' });
  });
}
