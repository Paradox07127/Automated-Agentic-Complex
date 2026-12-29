import { BridgeFailure } from '../../common/bridge.ts';
import type { ActionPlayed } from '../../common/c3.ts';
import { parseJson } from '../../common/json.ts';
import type { StreamEvent } from '../../common/page.ts';
import type { HostLink } from '../renderer/link.ts';
import { asObject, errorText } from '../../../../../protocol/ui-bridge/values.mts';

interface DanceCommandOptions {
  link: Pick<HostLink, 'currentCharacter' | 'livePlays' | 'playListed' | 'stopAction' | 'on'>;
  /** The song made for the character, at once or once it is. */
  folder(character: string, id: string, signal: AbortSignal): string | Promise<string>;
  post(path: string, body: unknown): Promise<{ status: number }>;
  log(line: string): void;
}

/** agentd's `/feed` `dance` event, for a dance another program asks for: agentd looks between `make` and `play` whether she is still free.
 *  `stop` ends every such dance; its dance_id, empty when agentd knows of none, never plays after it. */
interface FeedDance { request_id: string; op: 'make' | 'play' | 'stop'; dance_id: string; id: string; character: string }

export interface DanceCommands {
  received(e: StreamEvent): void;
  /** Whether a program and not the user had her play it. */
  owns(playId: string): boolean;
}

export function danceCommands(o: DanceCommandOptions): DanceCommands {
  const making = new Map<string, AbortController>(), plays = new Map<string, { danceId: string; id: string }>();
  let stopped = '', told: Promise<unknown> = Promise.resolve();
  const tell = (playId: string, phase: ActionPlayed['phase'], reason: string | null): void => {
    const { danceId, id } = plays.get(playId)!;
    if (phase !== 'started') plays.delete(playId);
    // agentd takes requests side by side: its end must not come before its start.
    told = told.then(() => o.post('/behavior/action_played', { id, phase, program: danceId, ...(reason !== null && { reason }) }))
      .catch((e: unknown) => o.log(`dance ${danceId} ${phase} not told: ${errorText(e)}`));
  };
  o.link.on((e) => {
    if (e.kind === 'lost') for (const playId of [...plays.keys()]) tell(playId, 'interrupted', 'connection_lost');
    if (e.kind !== 'message' || e.message.type !== 'action_played') return;
    const m = e.message as ActionPlayed;
    if (plays.has(m.play_id)) tell(m.play_id, m.phase, m.reason);
  });
  const run = async (c: FeedDance): Promise<string | null> => {
    if (c.op === 'stop') {
      if (c.dance_id !== '') stopped = c.dance_id;
      const begun = making.size + plays.size;
      for (const stop of making.values()) stop.abort();
      for (const playId of plays.keys()) o.link.stopAction(playId);
      return begun > 0 ? null : 'not_dancing';
    }
    if (stopped === c.dance_id) return 'stopped';
    if (c.character !== o.link.currentCharacter) return 'character_changed';
    if (c.op === 'make') {
      const stop = new AbortController();
      making.set(c.dance_id, stop);
      try {
        // The making goes on when someone else waits for it too.
        const ended = new Promise<string>((resolve) => stop.signal.addEventListener('abort', () => resolve('stopped'), { once: true }));
        return await Promise.race([Promise.resolve(o.folder(c.character, c.id, stop.signal)).then(() => null), ended]);
      } finally {
        making.delete(c.dance_id);
      }
    }
    // A play of the user's that waits, or whose dance is being made, comes first too.
    if (o.link.livePlays.length > 0) return 'user_play';
    const playId = o.link.playListed(c.character, c.id, 1, false);
    if (playId === null) return 'not_sent';
    plays.set(playId, { danceId: c.dance_id, id: c.id });
    return null;
  };
  return {
    owns: (playId) => plays.has(playId),
    received: (e) => {
      if (e.event !== 'dance') return;
      const c = asObject(parseJson(e.data)) as unknown as FeedDance;
      void run(c).catch((error: unknown) => {
        o.log(`FEED dance ${c.op} ${c.id} failed: ${errorText(error)}`);
        return error instanceof BridgeFailure ? error.code : 'failed';
      }).then((reason) => o.post('/shell/receipts', { request_id: c.request_id, ok: reason === null, ...(reason !== null && { reason }) }))
        .catch((error: unknown) => o.log(`FEED dance request=${c.request_id} not answered: ${errorText(error)}`));
    },
  };
}
