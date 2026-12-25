// The companion's runtime state in one value; `runtimeJson` is the `app.runtime` wire (web/src/bridge/runtimeSnapshot.ts).
import type { ChildState } from './agentd.ts';
import type { GroundLine } from './avatar-resize.ts';
import type { Stats } from './c3.ts';
import type { CharacterGender } from './character.ts';
import { isObject, parseJson } from './json.ts';
import { PushSource } from './push.ts';
import type { SwitchFailure } from './switch.ts';
import type { StartInstalls } from '../../../../protocol/ui-bridge/components.mts';
import { type RestartWait, SERVICE_IDS, type ServiceId, type ServiceMode, type UpdateOffer } from '../../../../protocol/ui-bridge/shell.mts';

type RuntimeChild = 'agentd' | 'avatar';

interface ProcessStage {
  state: ChildState;
  pid: number | null;
}

export interface CharacterView {
  current: string | null;
  shown: string | null;
  agentd: string | null;
  pending: string | null;
  switching: boolean;
  failure: SwitchFailure | null;
}

type TtsPhase = 'unknown' | 'probing' | 'ready' | 'cold' | 'unreachable' | 'off';
const TTS_PHASES: readonly string[] = ['unknown', 'probing', 'ready', 'cold', 'unreachable', 'off'];

interface TtsView {
  phase: TtsPhase;
  reason: string | null;
}

/** Until agentd's current run reports its voice. */
const NO_TTS: TtsView = { phase: 'unknown', reason: null };

/** One of `services` as the shell runs it. */
export interface ServiceView {
  mode: ServiceMode;
  /** The local process's; null in other modes. */
  state: ChildState | null;
  pid: number | null;
  /** The last failure's text. */
  detail: string | null;
  /** Under `url`, whether the address took a TCP connection at the last check; null before the first and in other modes. */
  reachable: boolean | null;
}

/** What her renderer last told. */
interface AvatarView {
  /** The one to name while `character.current` is not known yet: the renderer's, else the one to be launched. */
  character: string | null;
  appearance: string | null;
  scale: number;
  speaking: boolean;
  gpuLoad: Stats['gpu_load'];
}

/** `unauthorized`: agentd refused the token. */
export type AgentdConnection = 'offline' | 'connected' | 'unauthorized';

interface Runtime {
  /** Why the app started without config.json. */
  configError: string | null;
  /** Why config.json, which loaded at the start, no longer does. */
  configBroke: string | null;
  /** The `/feed` connection's. */
  connection: AgentdConnection;
  processes: Record<RuntimeChild, ProcessStage>;
  /** The platform helper; null where the shell has none. */
  helper: ProcessStage | null;
  character: CharacterView;
  /** The current character's, until the next one stands; null when her package does not say. */
  gender: CharacterGender | null;
  visibility: { hidden: boolean };
  avatar: AvatarView;
  /** Her standing line; null while no figure of hers is on a screen. */
  ground: GroundLine | null;
  tts: TtsView;
  services: Record<ServiceId, ServiceView>;
  installs: StartInstalls;
  /** What agentd starts again for: rows saved since its last start, by web id, and components installed or removed. */
  restarting: string[];
  /** What the restart waits for. */
  restartWaits: RestartWait[];
  update: UpdateOffer | null;
}

function initialRuntime(): Runtime {
  const stopped = (): ProcessStage => ({ state: { kind: 'stopped' }, pid: null });
  return {
    configError: null, configBroke: null, connection: 'offline', processes: { agentd: stopped(), avatar: stopped() }, helper: null,
    character: { current: null, shown: null, agentd: null, pending: null, switching: false, failure: null }, gender: null,
    visibility: { hidden: false }, avatar: { character: null, appearance: null, scale: 1, speaking: false, gpuLoad: null }, ground: null, tts: NO_TTS,
    services: Object.fromEntries(SERVICE_IDS.map((id) => [id, { mode: 'off', state: null, pid: null, detail: null, reachable: null }])) as Record<ServiceId, ServiceView>,
    installs: {},
    restarting: [],
    restartWaits: [],
    update: null,
  };
}

/** agentd's voice state wire (`state`, `reason`); null when `v` is not one. An unknown `state`
 *  reads `unknown`. */
function ttsView(v: unknown): TtsView | null {
  if (!isObject(v) || typeof v.state !== 'string' || (v.reason != null && typeof v.reason !== 'string')) return null;
  return { phase: TTS_PHASES.includes(v.state) ? v.state as TtsPhase : 'unknown', reason: (v.reason as string | undefined) ?? null };
}

/** agentd's `voice_state` event; null when `data` is not a voice state agentd reports. */
export function agentdTts(data: string): TtsView | null {
  return ttsView(parseJson(data));
}

/** The voice in a `GET /diag/state` body (`connections.tts`): agentd sends `voice_state` only on a change, so a run's
 *  first state is read there. */
export function diagTts(body: unknown): TtsView | null {
  return isObject(body) && isObject(body.connections) ? ttsView(body.connections.tts) : null;
}

/** agentd's local voice engine: gsv_server's and the text sidecar's pids, null while that process does not run. */
export interface VoicePids { server: number | null; sidecar: number | null }

/** `connections.tts.processes` in a `GET /diag/state` body; null when the body has none. */
export function diagVoicePids(body: unknown): VoicePids | null {
  const processes = isObject(body) && isObject(body.connections) && isObject(body.connections.tts) ? body.connections.tts.processes : null;
  if (!isObject(processes)) return null;
  const pid = (v: unknown) => (Number.isSafeInteger(v) && (v as number) > 0 ? v as number : null);
  return { server: pid(processes.server), sidecar: pid(processes.sidecar) };
}

const WIRE_STATE = {
  stopped: 'stopped', starting: 'starting', running: 'running', backoff: 'backoff', portInUse: 'port_in_use', failed: 'failed',
} as const satisfies Record<ChildState['kind'], string>;

/** A slot's state on the wire: `kind` snake_case, with `seconds` in backoff and `reason` when failed. */
function wireState(state: ChildState): { kind: (typeof WIRE_STATE)[ChildState['kind']]; seconds?: number; reason?: string } {
  return { kind: WIRE_STATE[state.kind], ...(state.kind === 'backoff' && { seconds: state.seconds }),
    ...(state.kind === 'failed' && { reason: state.reason }) };
}

/** The `app.runtime` wire: snake_case keys, every optional present as null so the web sees a fixed shape. */
function runtimeJson(s: Runtime) {
  const process = (p: ProcessStage) => ({
    state: WIRE_STATE[p.state.kind], pid: p.pid, backoff: p.state.kind === 'backoff' ? p.state.seconds : null,
    reason: p.state.kind === 'failed' ? p.state.reason : null,
    code: 'code' in p.state ? p.state.code ?? null : null, detail: 'detail' in p.state ? p.state.detail ?? null : null,
  });
  const { current, shown, switching } = s.character, t = s.tts;
  return {
    config_error: s.configError,
    config_broke: s.configBroke,
    agentd_connection: s.connection,
    processes: { agentd: process(s.processes.agentd), avatar: process(s.processes.avatar), helper: s.helper && process(s.helper) },
    character: { current, shown, switching, gender: s.gender },
    visibility: s.visibility,
    // In whole percent, as the pages show it: a resize drag moves it at every step.
    avatar: { character: s.avatar.character, appearance: s.avatar.appearance, scale: Math.round(s.avatar.scale * 100) / 100,
      speaking: s.avatar.speaking, gpu_load: s.avatar.gpuLoad,
      ground: s.ground && { at: Math.round(s.ground.at), min: Math.ceil(s.ground.min), max: Math.floor(s.ground.max) } },
    tts: { state: t.phase, reason: t.reason },
    services: Object.fromEntries(SERVICE_IDS.map((id) => [id, { ...s.services[id], state: s.services[id].state && wireState(s.services[id].state) }])) as
      Record<ServiceId, Omit<ServiceView, 'state'> & { state: ReturnType<typeof wireState> | null }>,
    installs: s.installs,
    restarting: s.restarting,
    restart_waits: s.restartWaits,
    update: s.update,
  };
}

/** The one `Runtime` and its `app.onRuntime` source, which drops a value equal to the last. */
export class RuntimeState {
  readonly events = new PushSource('runtime');
  private current = initialRuntime();

  constructor() {
    this.set({});
  }

  snapshot() { return runtimeJson(this.current); }

  set(patch: Partial<Runtime>): void {
    const { processes: before } = this.current, agentd = patch.processes?.agentd.state;
    const newRun = agentd !== undefined && JSON.stringify(agentd) !== JSON.stringify(before.agentd.state);
    this.current = { ...this.current, ...(newRun && { tts: NO_TTS }), ...patch };
    this.events.send(this.snapshot());
  }
}
