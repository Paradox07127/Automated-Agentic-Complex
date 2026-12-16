// agentd decides where she stands in the room scene. The shell reports the room the renderer runs and its stations'
// summary (`POST /scene/active`), sends each `/feed` `station` event to the renderer (HostLink.sendStation) and answers
// it with `POST /scene/receipts`. stations.json is read for the report alone and judged by agentd. Platform-free.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StreamEvent } from '../../common/page.ts';
import type { CommandResult, HostLink } from '../renderer/link.ts';

/** The room the renderer was launched with: its scene project id and room package directory. */
export interface LaunchedRoom { id: string; dir: string }

export type SceneReport = { scene: null }
  | { scene: string; default: unknown; stations: { id: unknown; cameras: unknown[]; when: unknown; side: unknown }[] };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The `POST /scene/active` body for `room`: each station's id, camera ids, `when` and `side` as stations.json has them,
 *  none for a room without a readable stations.json. */
export function sceneReport(room: LaunchedRoom | null): SceneReport {
  if (room === null) return { scene: null };
  let v: unknown;
  try {
    v = JSON.parse(readFileSync(join(room.dir, 'stations.json'), 'utf8'));
  } catch {
    v = null;
  }
  const rows = isObject(v) && Array.isArray(v.stations) ? v.stations.filter(isObject) : [];
  return { scene: room.id, default: isObject(v) ? v.default ?? null : null, stations: rows.map((s) => ({ id: s.id,
    cameras: Array.isArray(s.cameras) ? s.cameras.map((c: unknown) => (isObject(c) ? c.id : c)) : [],
    when: s.when ?? [], side: s.side ?? null })) };
}

export interface SceneReporterOptions {
  /** agentd's HTTP API. */
  post(path: string, body: unknown): Promise<{ status: number }>;
  /** The companion log. */
  log(line: string): void;
}

/** `launched` at each renderer launch; a room is reported once its renderer says hello (`connected`), so agentd sends
 *  no station before the renderer lists what it takes, and none at once. `again` repeats the last report for an agentd
 *  that started since. A run that never had a room reports nothing. */
export function sceneReporter(o: SceneReporterOptions): { launched(room: LaunchedRoom | null): void; connected(): void; again(): void } {
  let last: SceneReport = { scene: null }, reported = false;
  const send = () => {
    const body = last;
    reported = true;
    void o.post('/scene/active', body).then(({ status }) => o.log(`SCENE active scene=${body.scene} status=${status}`),
      (error: unknown) => o.log(`SCENE active scene=${body.scene} failed: ${error instanceof Error ? error.message : String(error)}`));
  };
  return {
    launched(room) {
      last = sceneReport(room);
      if (room === null && reported) send();
    },
    connected() {
      if (last.scene !== null) send();
    },
    again() {
      if (reported) send();
    },
  };
}

/** seq: the feed event's, which agentd orders the receipts of one scene by. */
export interface FeedStation { seq: number; requestId: string; station: string; camera?: string }

const STATION_KEYS = ['seq', 'request_id', 'station', 'camera'];

/** Null for another event or one that does not decode. */
export function feedStation(e: { event: string; data: string }): FeedStation | null {
  if (e.event !== 'station') return null;
  let v: unknown;
  try {
    v = JSON.parse(e.data);
  } catch {
    return null;
  }
  if (!isObject(v) || !Object.keys(v).every((k) => STATION_KEYS.includes(k))) return null;
  const { seq, request_id: requestId, station, camera } = v;
  if (!Number.isInteger(seq) || typeof requestId !== 'string' || !/^[0-9a-f]{16}$/.test(requestId)
    || typeof station !== 'string' || station === '' || (camera !== undefined && (typeof camera !== 'string' || camera === ''))) return null;
  return { seq: seq as number, requestId, station, ...(camera !== undefined && { camera: camera as string }) };
}

export interface StationCommandOptions extends SceneReporterOptions {
  link: Pick<HostLink, 'sendStation'>;
}

/** The `/feed` subscriber (AgentStore.subscribe): the renderer's answer, or `no_capability` when it does not list
 *  `stations`, goes back as the receipt. */
export function stationCommands(o: StationCommandOptions): (e: StreamEvent) => void {
  return (e) => {
    const c = feedStation(e);
    if (c === null) return;
    const answer = (r: CommandResult) => {
      void o.post('/scene/receipts', { request_id: c.requestId, seq: c.seq, ok: r.ok, ...(r.ok ? {} : { reason: r.reason }) }).then(
        ({ status }) => o.log(`FEED station request=${c.requestId} ok=${r.ok}${r.ok ? '' : ` reason=${r.reason}`} receipt=${status}`),
        (error: unknown) => o.log(`FEED station request=${c.requestId} failed: ${error instanceof Error ? error.message : String(error)}`));
    };
    if (!o.link.sendStation({ station: c.station, ...(c.camera !== undefined && { camera: c.camera }) }, answer)) {
      answer({ ok: false, reason: 'no_capability' });
    }
  };
}
