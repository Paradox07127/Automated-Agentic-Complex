// What the renderer link reports to agentd beside trace and receipts (forward.ts): an interrupted speech, the playback
// receipts, her behavior capabilities and whether she is shown, config.json's behavior switches and state switch each time agentd
// runs, and her character's motion settings from config.json; with the touch switches from config.json and her
// `motion.stroke` for the stack.
import { type Body, behaviorCapabilities, touchSettings } from '../../common/c3.ts';
import type { A2c } from '../../common/c3.generated.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { storedSwitches } from '../../common/looks.ts';
import { loadOverrides, sentOverrides } from '../../common/motion-overrides.ts';
import { behaviorSwitches } from '../../common/settings.ts';
import { sleep } from '../../common/sleep.ts';
import { shellPlatform } from '../platform/index.ts';
import type { LinkEvent, LinkOptions } from './link.ts';

export interface ReportPorts {
  /** One that throws counts as status 0. */
  agentd: Pick<AgentdApi, 'request'>;
  /** agentd is running. */
  agentdRunning(): boolean;
  /** config.json as saved now, {} for none; does not throw. */
  settings(): Record<string, unknown>;
  /** Her hover buttons are open (DesktopAssembly.dockShown); absent is false. */
  dockOpen?(): boolean;
  /** The system asks for less motion; absent is false. */
  reducedMotion?(): boolean;
  /** The hostlink log, `HOSTLINK ` in front. */
  log(line: string): void;
  /** The companion log. */
  companionLog(line: string): void;
  /** WebStack.stroke: her snap for the stack panel ended a stroke. */
  stroke(token: string): void;
  /** The pause before PUT /behavior/capabilities tries a 409 again; tests skip it. */
  wait?(ms: number): Promise<void>;
  /** An utterance's `playback()` changed. */
  playbackChanged?(): void;
  /** PUT /behavior/capabilities answered 2xx. */
  capabilitiesDelivered?(): void;
}

type Capabilities = Record<string, string | null>;

/** Where her voice is in an utterance (agentd's utterance_id, which the `/feed` line carries too): `playing` from a clause's
 *  started, `ended` at its ended, `stopped` at interrupted or failed. */
type UtterancePlayback = 'playing' | 'ended' | 'stopped';
const PLAYBACK: Readonly<Record<string, UtterancePlayback>> = { started: 'playing', ended: 'ended', interrupted: 'stopped', failed: 'stopped' };
/** The latest utterances `playback()` keeps. */
const UTTERANCES = 16;

/** HostLink's `onSpeechCancelled`, `onPlayback`, `onMotionStroke`, `touchSettings` and `onMotionSettings`; `linkEvent`
 *  for `HostLink.on`; `visibility` after each hide or show; `agentdReady` each time agentd starts running (visibility,
 *  behavior switches, state switch, capabilities and motion settings); `dockChanged` the behavior switches again. */
export function rendererReports(o: ReportPorts) {
  const status = async (method: string, path: string, json: unknown) => {
    try {
      return (await o.agentd.request(method, path, json)).status;
    } catch {
      return 0;
    }
  };
  const wait = o.wait ?? sleep;
  /** `attempt` until `again` is false for its answer, `line` logged before the first retry and the pause from 250 ms doubling
   *  to 5 s; null when `current` is false after a pause. */
  const retry = async <T>(attempt: () => Promise<T>, again: (answer: T) => boolean, current: () => boolean, line: string) => {
    let tries = 0, pause = 250;
    for (;;) {
      const answer = await attempt();
      tries += 1;
      if (!again(answer)) return { answer, tries };
      if (tries === 1) o.log(line);
      await wait(pause);
      pause = Math.min(pause * 2, 5000);
      if (!current()) return null;
    }
  };

  // The latest table, put again in each agentd run until one answers 2xx.
  let latest: { character: string; capabilities: Capabilities } | null = null;
  let dispatchesUnit = false;
  let run = 0;
  let delivered: { run: number; key: string } | null = null;
  /** Bumped by each lost link: a PUT the old renderer sent is no delivery for the next. */
  let linkGeneration = 0;
  let capabilityTail: Promise<void> = Promise.resolve();
  const key = (l: { character: string; capabilities: Capabilities }) =>
    JSON.stringify([l.character, Object.entries(l.capabilities).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]);
  const deliver = () => {
    capabilityTail = capabilityTail.then(async () => {
      if (latest === null) return;
      const sent = latest, sentRun = run, sentLink = linkGeneration;
      if (delivered?.run === sentRun && delivered.key === key(sent)) return;
      // A 409 (agentd's character switch has not committed) is tried again until this link ends or a newer table comes.
      const done = await retry(() => status('PUT', '/behavior/capabilities', { character_id: sent.character, capabilities: sent.capabilities }),
        (answer) => answer === 409, () => sentLink === linkGeneration && latest !== null && key(latest) === key(sent),
        `capabilities ${sent.character}: agentd answers 409, trying again until it takes them`);
      if (done === null) return;
      const { answer, tries } = done;
      if (tries > 1 && answer >= 200 && answer < 300) o.log(`capabilities ${sent.character}: delivered after ${tries} tries`);
      if (answer >= 200 && answer < 300 && sentLink === linkGeneration) {
        delivered = { run: sentRun, key: key(sent) };
        o.capabilitiesDelivered?.();
      }
    });
  };

  // The character's action switches, motion overrides without notes as config.json has them now, put again in
  // each agentd run while they change; a 409 character_changed waits for agentd's switch to commit.
  let character: string | null = null;
  let motionDelivered: { run: number; key: string } | null = null;
  let motionTail: Promise<void> = Promise.resolve();
  const motionPrefs = (id: string) => {
    const raw = o.settings();
    const overrides = loadOverrides(raw, id);
    return { character_id: id, action_switches: storedSwitches(raw, id) ?? {},
      motion_overrides: overrides ? sentOverrides(overrides) : { chains: {}, pools: {}, blend_in: {} } };
  };
  const deliverMotion = () => {
    motionTail = motionTail.then(async () => {
      // agentdReady sends the latest ones.
      if (character === null || !o.agentdRunning()) return;
      const body = motionPrefs(character), sentRun = run, sentKey = JSON.stringify(body), sentLink = linkGeneration;
      if (motionDelivered?.run === sentRun && motionDelivered.key === sentKey) return;
      const done = await retry(async () => {
        try {
          const r = await o.agentd.request('PUT', '/behavior/motion_prefs', body);
          return { status: r.status, reply: JSON.parse(Buffer.from(r.body).toString('utf8')) as Record<string, unknown> };
        } catch {
          return { status: 0, reply: {} as Record<string, unknown> };
        }
      }, (answer) => answer.reply.error === 'character_changed',
      // agentd's next run, the next renderer, or the newer body, sends its own.
      () => o.agentdRunning() && sentLink === linkGeneration && character === body.character_id && JSON.stringify(motionPrefs(character)) === sentKey,
      `motion_prefs ${body.character_id}: agentd is switching character, trying again until it takes them`);
      if (done === null) return;
      const { answer, tries } = done;
      if (answer.status !== 200) return o.log(`motion_prefs ${body.character_id} status=${answer.status}`);
      if (tries > 1) o.log(`motion_prefs ${body.character_id}: went through after ${tries} tries`);
      if (sentLink === linkGeneration) motionDelivered = { run: sentRun, key: sentKey };
      const switches = (answer.reply.action_switches as { adjusted?: unknown[] } | undefined)?.adjusted ?? [];
      const overrides = (answer.reply.motion_overrides as { adjusted?: unknown[] } | undefined)?.adjusted ?? [];
      if (switches.length > 0 || overrides.length > 0) {
        o.log(`motion_prefs ${body.character_id} adjusted switches=${JSON.stringify(switches)} overrides=${JSON.stringify(overrides)}`);
      }
    });
  };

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
    const speech = String(body.speech_id ?? ''), next = PLAYBACK[String(body.state)];
    const utterance = typeof body.utterance_id === 'string' ? body.utterance_id : speechUtterance.get(speech);
    if (utterance === undefined || next === undefined) return;
    if (next === 'playing') speechUtterance.set(speech, utterance);
    else speechUtterance.delete(speech);
    if (utterances.get(utterance) === next) return;
    utterances.delete(utterance);
    utterances.set(utterance, next);
    if (utterances.size > UTTERANCES) utterances.delete(utterances.keys().next().value!);
    o.playbackChanged?.();
  };

  const putSwitches = async () => {
    const raw = o.settings();
    const behavior = await status('PUT', '/behavior/switches', behaviorSwitches(raw, shellPlatform(), o.dockOpen?.() ?? false, o.reducedMotion?.() ?? false));
    if (behavior !== 200) o.log(`behavior switches put status=${behavior}`);
    return raw;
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
          if (answer !== 200) o.log(`playback forward speech_id=${String(body.speech_id ?? '')} status=${answer}`);
        });
      },
      onMotionStroke: (token: string) => o.stroke(token),
      touchSettings: () => touchSettings(o.settings(), shellPlatform()),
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
        latest = null;
        delivered = null;
        character = null;
        motionDelivered = null;
        dispatchesUnit = false;
        linkGeneration += 1;
        return;
      }
      if (e.kind === 'hello') dispatchesUnit = e.hello.capabilities.includes('dispatch_unit');
      if (e.kind !== 'message' || e.message.type !== 'actions') return;
      if (e.message.error === undefined) {
        character = e.message.character;
        deliverMotion();
      }
      const capabilities = behaviorCapabilities(e.message);
      if (capabilities === null) return;
      // C3's table is the renderer's sixteen keys; that it flies a unit is in its hello.
      latest = { character: e.message.character, capabilities: dispatchesUnit ? { ...capabilities, dispatch_unit: null } : capabilities };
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
    dockChanged: () => {
      if (!o.agentdRunning()) return;
      visibilityTail = visibilityTail.then(async () => {
        await putSwitches();
      });
    },
  };
}
