// What the renderer link reports to agentd beside trace and receipts (forward.ts).
import { type Body, type BodyState, behaviorCapabilities, touchSettings } from '../../common/c3.ts';
import type { A2c } from '../../common/c3.generated.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { sleep } from '../../common/sleep.ts';
import { parseJson } from '../../common/json.ts';
import { shellPlatform } from '../platform/index.ts';
import type { LinkEvent, LinkOptions, MotionEdits } from './link.ts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';
import { slip } from '../log.ts';

interface ReportPorts {
  agentd: Pick<AgentdApi, 'request'>;
  agentdRunning(): boolean;
  /** config.json as saved now, {} for none; does not throw. */
  settings(): Record<string, unknown>;
  /** Her hover buttons are open. */
  dockOpen?(): boolean;
  /** Her weapon's switch is off. */
  weaponHidden(): boolean;
  /** The hostlink log, `HOSTLINK ` in front. */
  log(line: string): void;
  /** A speech she plays began or ended. */
  speechChanged?(): void;
  /** Whether a line that is no answer goes on (agentd's `own`), at each receipt of a speech. */
  ownLine?(goesOn: boolean): void;
  /** An utterance's `playback()` changed. */
  playbackChanged?(): void;
  /** The package whose body the character has now (HostLink.dressed). */
  dressed(character: string): string;
  /** What the user changed of the character's motions, for the renderer. */
  motionEdits(character: string, edits: MotionEdits): void;
  /** `put` in the order of her states, with her latest one: agentd takes both together. */
  withBodyState<T>(put: (state: BodyState | null) => Promise<T>): Promise<T>;
}

/** Where her voice is in an utterance (agentd's utterance_id, which the `/feed` line carries too): `playing` from a clause's
 *  started, `ended` at its ended, `stopped` at interrupted or failed. */
type UtterancePlayback = 'playing' | 'ended' | 'stopped';
const PLAYBACK: Readonly<Record<string, UtterancePlayback>> = { started: 'playing', ended: 'ended', interrupted: 'stopped', failed: 'stopped' };
/** The latest utterances `playback()` keeps. */
const UTTERANCES = 16;

export function rendererReports(o: ReportPorts) {
  /** The answer's status and JSON object; status 0 when the request fails. */
  const request = async (method: string, path: string, json: unknown): Promise<{ status: number; reply: Record<string, unknown> }> => {
    try {
      const r = await o.agentd.request(method, path, json);
      return { status: r.status, reply: asObject(parseJson(Buffer.from(r.body).toString('utf8'))) ?? {} };
    } catch (e) {
      slip(e);
      return { status: 0, reply: {} };
    }
  };
  const status = async (method: string, path: string, json: unknown) => (await request(method, path, json)).status;

  /** One more each time agentd starts, and each lost link: what an earlier one took is put again. */
  let run = 0, link = 0;
  /** A function that puts `table()` (null: nothing to put) once per agentd run and link while it stays the same, or `again`,
   *  each put after the one before it. One that `early` says agentd cannot take yet is tried again after 250 ms
   *  doubling to 5 s until it takes the table or the table, run or link is another. */
  const putter = <T extends object>(path: string, read: () => T | null, early: (a: { status: number; reply: Record<string, unknown> }) => boolean,
    taken?: (sent: T, reply: Record<string, unknown>) => void, put = (sent: T) => request('PUT', path, sent)) => {
    let tail: Promise<void> = Promise.resolve(), delivered = '';
    // A renderer can connect during an import before the new service starts.
    const table = () => o.agentdRunning() ? read() : null;
    const key = (value = table()) => JSON.stringify([run, link, value]);
    return (again = false) => {
      // Hiding ends collaboration even if she is shown again before the preceding PUT returns.
      const queued = path === '/avatar/visibility' ? table() : null, service = run;
      tail = tail.then(async () => {
        if (again) delivered = '';
        const sent = queued && service === run && o.agentdRunning() ? queued : table(), sentKey = key(sent);
        if (sent === null || sentKey === delivered) return;
        for (let pause = 250; ; pause = Math.min(pause * 2, 5000)) {
          const answer = await put(sent);
          if (early(answer)) {
            if (key() !== sentKey) return;
            if (pause === 250) o.log(`${path} status=${answer.status}, trying again until agentd takes it`);
            await sleep(pause);
            if (key() !== sentKey) return;
            continue;
          }
          if (answer.status < 200 || answer.status >= 300) return o.log(`${path} status=${answer.status}`);
          delivered = sentKey;
          if (taken && key() === sentKey) taken(sent, answer.reply);
          return;
        }
      });
    };
  };

  // The renderer switches first. Both reports belong to the character agentd has confirmed.
  let confirmed: string | null = null;
  let capabilities: { character_id: string; body_id: string; capabilities: Record<string, boolean> } | null = null;
  let dispatchesUnit = false;
  const deliver = putter('/behavior/capabilities', () => capabilities?.character_id === confirmed ? capabilities : null, (a) => a.status === 409, undefined,
    (sent) => o.withBodyState((body_state) => request('PUT', '/behavior/capabilities', { ...sent, body_state })));

  // A reload can replace the motion list without changing the character id.
  let character: string | null = null, list = 0;
  const deliverMotion = putter('/behavior/motion_edits', () => character !== null && character === confirmed ? { character, list } : null,
    (a) => a.reply.error === 'character_changed', (sent, reply) => o.motionEdits(sent.character, reply as unknown as MotionEdits),
    (sent) => request('GET', `/behavior/motion_edits?character_id=${encodeURIComponent(sent.character)}`, undefined));

  let shown = { visible: true, reason: null as string | null };
  // The host orders playback receipts, but their HTTP replies can cross.
  let cameraPlayback: Body<A2c['playback']> | null = null;
  const clearSpeech = () => {
    if (cameraPlayback) o.ownLine?.(false);
    cameraPlayback = null;
  };
  const putVisibility = putter('/avatar/visibility', () => ({ ...shown, dock_open: o.dockOpen?.() ?? false, weapon_hidden: o.weaponHidden() }),
    (a) => a.status === 0 || a.status >= 500);
  // The link's own connection_lost receipt has no utterance_id: an open speech's comes from its started.
  const utterances = new Map<string, UtterancePlayback>();
  const speechUtterance = new Map<string, string>();
  const notePlayback = (body: Body<A2c['playback']>) => {
    const speech = body.speech_id, next = PLAYBACK[body.state], utterance = body.utterance_id ?? speechUtterance.get(speech);
    if (utterance === undefined || next === undefined) return;
    if (next === 'playing') speechUtterance.set(speech, utterance);
    else speechUtterance.delete(speech);
    if (utterances.get(utterance) === next) return;
    utterances.delete(utterance);
    utterances.set(utterance, next);
    if (utterances.size > UTTERANCES) utterances.delete(utterances.keys().next().value!);
    o.playbackChanged?.();
  };

  return {
    options: {
      onSpeechCancelled: (speechId: string, reason: string) => {
        void status('POST', '/speech/cancel', { reason, speech_id: speechId })
          .then((answer) => o.log(`speech_cancel id=${speechId} reason=${reason} status=${answer}`));
      },
      onPlayback: (body: Body<A2c['playback']>) => {
        o.speechChanged?.();
        notePlayback(body);
        if (shown.visible && (body.state === 'started' || cameraPlayback?.speech_id === body.speech_id)) cameraPlayback = body;
        void request('POST', '/speech/playback', body).then(({ status: answer, reply }) => {
          if (answer !== 200) o.log(`playback forward speech_id=${body.speech_id} status=${answer}`);
          else if (cameraPlayback === body) o.ownLine?.(reply.own === true);
        });
      },
      touchSettings: () => touchSettings(o.settings(), shellPlatform()),
      soundOutput: () => (o.settings().sound_output_device as string | undefined) ?? '',
    } satisfies Partial<LinkOptions>,
    /** The latest utterances' playback by utterance_id, for `desktop.onState`. */
    playback: (): Record<string, UtterancePlayback> => Object.fromEntries(utterances),
    linkEvent: (e: LinkEvent) => {
      // agentd forgets her body at each PUT, so the renderer that connects next puts its table even if it is the same.
      if (e.kind === 'lost') {
        clearSpeech();
        capabilities = null;
        character = null;
        link += 1;
        // Hiding her ends the renderer, and a put tried again stops at the lost link.
        putVisibility();
        return;
      }
      if (e.kind === 'layers') putVisibility();
      if (e.kind === 'character' && (e.event.kind === 'changed' || e.event.kind === 'lateChanged')) {
        clearSpeech();
        if (e.event.id !== character) character = null;
      }
      // Loaded again with the same table: agentd lets her try the motions the old package's files refused.
      // In another body her own list comes after this.
      if (e.kind === 'character' && e.event.kind === 'changed' && e.event.id === capabilities?.character_id && o.dressed(e.event.id) === capabilities.body_id) deliver(true);
      if (e.kind === 'hello') dispatchesUnit = e.hello.capabilities.includes('dispatch_unit');
      if (e.kind !== 'message' || e.message.type !== 'actions') return;
      if (e.message.error === undefined) {
        character = e.message.character;
        list += 1;
        deliverMotion();
      }
      const table = behaviorCapabilities(e.message);
      if (table === null) return;
      // C3's table is the renderer's; that it flies a unit is in its hello.
      capabilities = { character_id: e.message.character, body_id: o.dressed(e.message.character), capabilities: dispatchesUnit ? { ...table, dispatch_unit: true } : table };
      deliver();
    },
    visibility: (hidden: boolean, reason: string) => {
      if (hidden) clearSpeech();
      shown = { visible: !hidden, reason };
      putVisibility();
    },
    agentdReady: () => {
      clearSpeech();
      run += 1;
      confirmed = null;
      putVisibility();
    },
    agentdCharacter: (id: string | null) => {
      if (id === confirmed) return;
      confirmed = id;
      if (id === null) return;
      deliver(true);
      deliverMotion();
    },
    /** Her hover buttons opened or closed; while agentd is not running its next
     *  agentdReady sends them. */
    dockChanged: () => putVisibility(),
  };
}
