// What the renderer link reports to agentd beside trace and receipts (forward.ts).
import { type Body, type BodyState, behaviorCapabilities, touchSettings } from '../../common/c3.ts';
import type { A2c } from '../../common/c3.generated.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { loadOverrides } from '../../common/motion-overrides.ts';
import { behaviorSwitches } from '../../common/settings.ts';
import { sleep } from '../../common/sleep.ts';
import { parseJson } from '../../common/json.ts';
import { shellPlatform } from '../platform/index.ts';
import type { LinkEvent, LinkOptions } from './link.ts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';

/** PUT /behavior/motion_prefs' answer (protocol/C6-agentd-api/schemas/behavior-motion-prefs.json). */
interface MotionPrefsReply { switches: Record<string, boolean>; motion_overrides: { adjusted: unknown[] } }

interface ReportPorts {
  agentd: Pick<AgentdApi, 'request'>;
  agentdRunning(): boolean;
  /** config.json as saved now, {} for none; does not throw. */
  settings(): Record<string, unknown>;
  /** Her hover buttons are open. */
  dockOpen?(): boolean;
  /** The system asks for less motion. */
  reducedMotion?(): boolean;
  /** Her weapon's switch is off. */
  weaponHidden(): boolean;
  /** The hostlink log, `HOSTLINK ` in front. */
  log(line: string): void;
  /** The companion log. */
  companionLog(line: string): void;
  /** An utterance's `playback()` changed. */
  playbackChanged?(): void;
  /** agentd's switches of the character's motions, for the renderer. */
  motionSwitches(character: string, switches: Record<string, boolean>): void;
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
    } catch {
      return { status: 0, reply: {} };
    }
  };
  const status = async (method: string, path: string, json: unknown) => (await request(method, path, json)).status;

  /** One more each time agentd starts, and each lost link: what an earlier one took is put again. */
  let run = 0, link = 0;
  /** A function that puts `table()` (null: nothing to put) once per agentd run and link while it stays the same, or `again`,
   *  each put after the one before it. agentd refuses her tables until it speaks as her: tried again after 250 ms
   *  doubling to 5 s until it takes the table or the table, run or link is another. */
  const putter = <T extends object>(path: string, table: () => T | null, early: (a: { status: number; reply: Record<string, unknown> }) => boolean,
    taken: (sent: T, reply: Record<string, unknown>) => void = () => {}, put = (sent: T) => request('PUT', path, sent)) => {
    let tail: Promise<void> = Promise.resolve(), delivered = '';
    const key = () => JSON.stringify([run, link, table()]);
    return (again = false) => {
      tail = tail.then(async () => {
        if (again) delivered = '';
        const sent = table(), sentKey = key(), sentLink = link;
        if (sent === null || sentKey === delivered) return;
        for (let pause = 250; ; pause = Math.min(pause * 2, 5000)) {
          const answer = await put(sent);
          if (early(answer)) {
            if (pause === 250) o.log(`${path}: agentd does not speak as her yet, trying again until it takes them`);
            await sleep(pause);
            if (key() !== sentKey) return;
            continue;
          }
          if (answer.status < 200 || answer.status >= 300) return o.log(`${path} status=${answer.status}`);
          if (sentLink !== link) return;
          delivered = sentKey;
          return taken(sent, answer.reply);
        }
      });
    };
  };

  let capabilities: { character_id: string; capabilities: Record<string, string | null> } | null = null;
  let dispatchesUnit = false;
  const deliver = putter('/behavior/capabilities', () => capabilities, (a) => a.status === 409, undefined,
    (sent) => o.withBodyState((body_state) => request('PUT', '/behavior/capabilities', { ...sent, body_state })));

  // Her motion overrides as config.json has them now; agentd answers with her switches.
  let character: string | null = null;
  const deliverMotion = putter('/behavior/motion_prefs', () => {
    if (character === null || !o.agentdRunning()) return null;
    return { character_id: character, motion_overrides: loadOverrides(o.settings(), character) ?? { pools: {}, blend_in: {} } };
  }, (a) => a.reply.error === 'character_changed', (sent, reply) => {
    const { switches, motion_overrides: { adjusted } } = reply as unknown as MotionPrefsReply;
    o.motionSwitches(sent.character_id, switches);
    if (adjusted.length > 0) o.log(`motion_prefs ${sent.character_id} adjusted=${JSON.stringify(adjusted)}`);
  });

  // Each put waits for the one before it.
  let shown = { visible: true, reason: null as string | null };
  let visibilityTail: Promise<void> = Promise.resolve();
  const putVisibility = () => {
    if (!o.agentdRunning()) return;
    const { visible, reason } = shown;
    visibilityTail = visibilityTail.then(async () => {
      const answer = await status('PUT', '/avatar/visibility', { visible, reason });
      if (answer !== 200) o.companionLog(`avatar visibility put visible=${visible} status=${answer}`);
    });
  };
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

  let toldWeaponHidden = false;
  const putSwitches = async () => {
    const raw = o.settings();
    toldWeaponHidden = o.weaponHidden();
    const behavior = await status('PUT', '/behavior/switches', behaviorSwitches(raw, shellPlatform(), o.dockOpen?.() ?? false, o.reducedMotion?.() ?? false, o.weaponHidden()));
    if (behavior !== 200) o.log(`behavior switches put status=${behavior}`);
    return raw;
  };
  const switchesChanged = () => {
    if (!o.agentdRunning()) return;
    visibilityTail = visibilityTail.then(async () => void await putSwitches());
  };

  return {
    options: {
      onSpeechCancelled: (speechId: string, reason: string) => {
        void status('POST', '/speech/cancel', { reason, speech_id: speechId })
          .then((answer) => o.log(`speech_cancel id=${speechId} reason=${reason} status=${answer}`));
      },
      onPlayback: (body: Body<A2c['playback']>) => {
        notePlayback(body);
        void status('POST', '/speech/playback', body).then((answer) => {
          if (answer !== 200) o.log(`playback forward speech_id=${body.speech_id} status=${answer}`);
        });
      },
      touchSettings: () => touchSettings(o.settings(), shellPlatform()),
      soundOutput: () => (o.settings().sound_output_device as string | undefined) ?? '',
      onMotionSettings: (id: string) => {
        character = id;
        deliverMotion();
      },
    } satisfies Partial<LinkOptions>,
    /** The latest utterances' playback by utterance_id, for `desktop.onState`. */
    playback: (): Record<string, UtterancePlayback> => Object.fromEntries(utterances),
    linkEvent: (e: LinkEvent) => {
      // agentd forgets her body at each PUT, so the renderer that connects next puts its table even if it is the same.
      if (e.kind === 'lost') {
        capabilities = null;
        character = null;
        link += 1;
        return;
      }
      if (e.kind === 'layers' && o.weaponHidden() !== toldWeaponHidden) switchesChanged();
      if (e.kind === 'hello') dispatchesUnit = e.hello.capabilities.includes('dispatch_unit');
      if (e.kind !== 'message' || e.message.type !== 'actions') return;
      if (e.message.error === undefined) {
        character = e.message.character;
        deliverMotion(true);
      }
      const table = behaviorCapabilities(e.message);
      if (table === null) return;
      // C3's table is the renderer's sixteen keys; that it flies a unit is in its hello.
      capabilities = { character_id: e.message.character, capabilities: dispatchesUnit ? { ...table, dispatch_unit: null } : table };
      deliver();
    },
    visibility: (hidden: boolean, reason: string) => {
      shown = { visible: !hidden, reason };
      putVisibility();
    },
    agentdReady: () => {
      putVisibility();
      // agentd keeps both in memory only.
      visibilityTail = visibilityTail.then(async () => {
        const raw = await putSwitches();
        const affects = typeof raw.state_affects_behavior === 'boolean' ? raw.state_affects_behavior : true;
        const state = await status('PUT', '/character/state/switch', { affects_behavior: affects });
        if (state !== 200) o.log(`state switch put status=${state}`);
      });
      run += 1;
      deliver();
      deliverMotion();
    },
    /** Her hover buttons opened or closed, or the system's reduce motion changed; while agentd is not running its next
     *  agentdReady sends them. */
    dockChanged: switchesChanged,
  };
}
