// The Companion's end of C3: on macOS it listens on <support>/run/avatar.sock and the renderer connects; on Windows it dials
// the named pipe the renderer creates, while a renderer process runs. One connection at a time.
import { DANCE_FOV, type DanceView } from '../../../../../protocol/ui-bridge/dances.mts';
import type { StageControl } from '../../../../../protocol/ui-bridge/motion.mts';
import { chmodSync, lstatSync, mkdirSync, rmSync } from 'node:fs';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { i18n } from '../../common/i18n.ts';
import { MAX_SOCKET_PATH, runEndpoint } from '../../common/agentd.ts';
import {
  type Actions, type AvatarHello, type BodyAction, type BodyState, type Box, type CompanionBuild,
  companionHello, decodeLine, type Body, detailOf, encodeLine, type Failure, helloFallback,
  type ReactionTrigger, SPEECH_CANCEL_REASONS, TERMINAL_BEHAVIOR_PHASES,
  fpsTier, MAX_LINE, type Stats, type UserFps, Watchdog,
} from '../../common/c3.ts';
import type { SettingValue } from '../../common/settings.ts';
import type { PictureEffects } from '../../common/camera-model.ts';
import { type A2c, type A2cMessage, a2cProblem, type C2a, type C2aMessage, isA2c } from '../../common/c3.generated.ts';
import { type AppearanceOption, type LayerOption, MODEL_LOOK, type ModReceipt, type ModValues, packageSettings } from '../../common/looks.ts';
import { type ErrorInput, LineLimiter } from '../../common/error-record.ts';
import type { PlayFrom } from '../../common/playlist.ts';
import type { SurfaceUpdate, SurfaceWindow } from '../../common/surfaces.ts';
import type { CharacterEvent } from '../../common/switch.ts';
import type { WindowDecision, WindowPose } from '../../common/window-scene.ts';
import { isDance } from '../dances.ts';
import { LineReader } from '../line-reader.ts';
import { AvatarBody } from './body.ts';
import { PACKAGE_CODES } from './unloadable.ts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';
import { Refusal } from '../../../../../protocol/errors/fault.ts';
import { slip } from '../log.ts';

export const hostSocketPath = (supportDir: string, uid: number): string => runEndpoint(supportDir, 'avatar', 'mac', uid);

/** Passed to the Windows renderer as `--agentic-complex-host-socket`. */
export const hostPipePath = (supportDir: string): string => runEndpoint(supportDir, 'avatar', 'windows', 0);


export type LinkEvent =
  | { kind: 'hello'; hello: AvatarHello }
  | { kind: 'message'; message: A2cMessage }
  | { kind: 'lost'; reason: string }
  /** She is told to end for a restart; `lost` follows. */
  | { kind: 'restarting' }
  /** The user or the shell hides her, whether a renderer runs or not. */
  | { kind: 'hidden' }
  | { kind: 'watchdog'; pid: number; reason: string }
  | { kind: 'character'; event: CharacterEvent }
  | { kind: 'appearance'; event: AppearanceEvent }
  | { kind: 'layers'; event: LayersEvent }
  /** The switches the user turned by hand on her: what they took off her or put back on. */
  | { kind: 'modSettings'; event: { character: string; appearance: string; values: ModValues } }
  | { kind: 'actionProgress'; progress: ActionProgress | null }
  /** `HostLink.performing` changed. */
  | { kind: 'performing' };

/** Where the play shown stands, `t` of `duration` seconds into the clip playing now. */
/** `rate`: how fast it plays; `shift`: how much earlier its music is than it began with; `part`: what of it repeats. */
export interface ActionProgress { playId: string; id: string; t: number; duration: number; paused: boolean; rate: number; shift: number; part: [number, number] | null }

type AppearanceEvent =
  | { kind: 'list'; character: string; current: string | null; options: AppearanceOption[]; atHello: boolean }
  | { kind: 'changed'; id: string }
  | { kind: 'failed'; id: string; reason: string };
type LayersEvent =
  | { kind: 'list'; character: string; layers: LayerOption[]; hidden: string[] }
  | { kind: 'changed'; hidden: string[] }
  | { kind: 'failed'; hidden: string[]; reason: string };

/** What the shell remembers of a character: sent with `set_character` and on each `actions`. */
export interface Remembered {
  hiddenLayers(character: string): string[] | null;
  modSettings(character: string): Record<string, ModValues>;
  /** The settings among her motions, `look_cursor` and `drag_sway`; agentd keeps her motions' switches. */
  switches(): Record<string, boolean>;
}

/** `code` is the bridge error code. */
export class ActionFailure extends Refusal {
  readonly code: string;
  constructor(code: string, message: string, why?: Refusal['why']) {
    super(message, why);
    this.code = code;
  }
}

const rejectedText = (reason: string): string => {
  switch (reason) {
    case 'missing': return i18n.t('appMain:link.missing');
    case 'unknown_action': return i18n.t('appMain:link.unknownAction');
    case 'not_playable': return i18n.t('appMain:shared.notPlayable');
    case 'busy': return i18n.t('appMain:shared.busy');
    default: return i18n.t('appMain:link.switching');
  }
};
const rejected = (reason: string) => new ActionFailure(reason, rejectedText(reason));
const unsupported = () => new ActionFailure('not_implemented', i18n.t('appMain:shared.motionsUnsupported'));
const disconnected = () => new ActionFailure('failed', i18n.t('appMain:shared.disconnected'));
const timedOut = () => new ActionFailure('failed', i18n.t('appMain:shared.timeout'), 'timed_out');
/** The failure of a request that ended with `why`: an `ack`'s error, `timeout` or `disconnected`. */
const refusal = (why: string, busy: string, other: string) => (why === 'timeout' ? timedOut() : why === 'disconnected' ? disconnected()
  : new ActionFailure('failed', why === 'busy' ? busy : other));
const captureFailure = (why: string) => new ActionFailure(['busy', 'unsupported', 'timeout'].includes(why) ? why : 'failed', why);

/** Seconds. `room` acks after its fades, the load and the first frame, a close after her leave chain. */
export const LINK_TIMING = { tick: 0.1, ack: 2, reply: 2, playStart: 35, relink: 20, reconnect: 0.5, character: 20,
  appearance: 10, capture: 10, looks: 60, cameraLive: 1 / 60, playBusy: 10, playRetry: 0.25, room: 15 } as const;
/** A gap between ticks over this, in seconds, is the main process stalled, not the renderer; well above timer jitter under load. */
const TICK_STALL = 1;
/** A tick this late, in seconds, goes to the log. */
const TICK_LATE = 0.05;

/** `at` in global points. */
export type ClickEvent = { kind: 'left'; at: { x: number; y: number }; region: string | null } | { kind: 'double' }
  | { kind: 'right'; at: { x: number; y: number } };
/** The right button held on her, `at` in global points. */
export interface RightDragEvent { phase: 'down' | 'move' | 'up'; at: { x: number; y: number } }
/** What the renderer asks of the surface source. */
export type SurfaceTrackEvent = { kind: 'track'; trackId: string; windowId: number; generation: number | null }
  | { kind: 'untrack'; trackId: string }
  /** `windowId`: she follows the window by herself (Windows). */
  | { kind: 'attach'; trackId: string | null; windowId: number | null };
/** The items as she sent them, `x` and `y` in global points. */
export interface DropEvent { items: Record<string, string>[]; x: number; y: number; truncated: boolean }
export interface PoseState { character: string; id: string | null }
/** `dx`, `dy`: points, right and down; `zoom`, `size`: factors on the camera's zoom and on her size; `rise`: points her standing line goes up. */
export interface CameraGesture { phase: 'began' | 'changed' | 'ended'; dx: number; dy: number; zoom: number; size: number; rise: number }
type TouchSettings = Omit<C2a['touch_settings'], 'v' | 'type'>;
/** The `ack` of a command, or `timeout` / `disconnected`. */
export type CommandResult = { ok: true } | { ok: false; reason: string };
/** `camera`: whether a dance is seen through its own camera; the page saves it (`mmd.setMedia`) instead of asking for it. */
const viewLine = ({ pan: [pan_x, pan_y], ...view }: DanceView) => ({ ...view, pan_x, pan_y });
const AT_REST: DanceView = { shot: 'full', fov: DANCE_FOV.rest, turn: 0, tilt: 0, zoom: 1, pan: [0, 0], aspect: 1 };
const controlFields = (c: StageControl) => {
  switch (c.op) {
    case 'seek': return { op: c.op, at_s: c.at };
    case 'rate': return { op: c.op, rate: c.rate };
    case 'loop': return { op: c.op, ...(c.part && { from_s: c.part[0], to_s: c.part[1] }) };
    case 'shift': return { op: c.op, by_s: c.by };
    case 'camera': return { op: c.op, on: c.on };
    case 'view': return { op: c.op, view: viewLine(c.view ?? AT_REST) };
    default: return { op: c.op };
  }
};
/** The anchor (`x` and `y` together), the scale and/or `ground`, points from the bottom of the visible frame up to her floor's
 *  front line. */
type PlacementAsk = Omit<C2a['set_placement'], 'v' | 'type' | 'req'>;
/** A message that takes a `req`, without it: command() numbers it. */
type Command = { [K in keyof C2a]: 'req' extends keyof C2a[K] ? Omit<C2a[K], 'req'> : never }[keyof C2a];
/** What the renderer plays her motions by of agentd's GET /behavior/motion_edits. */
export interface MotionEdits {
  switches: Record<string, boolean>;
  links: Record<string, { next?: string; exit?: string; hold_seconds?: number }>;
  motion_overrides: { blend_in: Record<string, number> };
}
/** `capture_looks`' request: each look's appearance of `character` in the package at `package` with its `overlay` under `effects`, written as a
 *  `width`×`height` PNG to its absolute `file`. */
export interface LooksRequest { package: string; overlay: string | null; character: string; effects: PictureEffects; width: number; height: number;
  looks: { id: string; file: string }[] }
export interface LivePosePayload {
  active: boolean;
  /** Of the picture an active one shows, in seconds. */
  time?: number;
  hips_node?: number;
  hips_pos?: [number, number, number];
  bones?: [number, number, number, number, number][];
  offsets?: [number, number, number, number][];
  face?: [string, number][];
}
/** Queued output past this many bytes closes the connection. */
const MAX_OUTPUT = 256 * 1024;

export interface LinkOptions {
  /** A Unix socket path (`unix`) or a named pipe (`pipe`). */
  path: string;
  transport: 'unix' | 'pipe';
  pid: number;
  build: CompanionBuild;
  fps(): { userFps: UserFps; batteryLow: boolean };
  log(line: string): void;
  /** What the main process was last asked: with it, a tick that came late goes to the log. */
  doing?(): string;
  /** Her window came to the front: a renderer that is not hidden said hello, or acked a `set_visible` true. */
  onAvatarShown?(): void;
  /** Gets each message the contract rejects. */
  recordError?(e: ErrorInput): void;
  remembered?: Remembered;
  /** Scales the reply timeouts; tests shorten them with it. */
  timeScale?: number;
  /** Each receiver below gets its message without `v` and `type`. */
  onBehaviorReceipt?(receipt: Body<A2c['behavior_receipt']>): void;
  onMotionState?(state: Body<A2c['motion_state']>): void;
  /** `user_dances` also while the next dance of a list is on its way. */
  onBodyState?(state: BodyState): void;
  onBodyAction?(action: BodyAction): void;
  onUnitState?(state: Body<A2c['unit_state']>): void;
  /** True before the user's `play_action`: agentd gives her body up; false once no user play is asked for or plays. */
  onUserPlay?(playing: boolean): void;
  onActionPlayed?(played: Body<A2c['action_played']>): void;
  /** The baked folder of the dance `id`, at once or after its bake, which `signal` gives up; null for an action of her package. */
  dance?(character: string, id: string, signal: AbortSignal): string | Promise<string> | null;
  /** The place the dance `id` is first seen from; null without one of its own. */
  danceView?(id: string): DanceView | null;
  /** The look of the dance `id` by config key; empty without one of its own. */
  danceLook?(id: string): Record<string, SettingValue>;
  onMotionRequest?(request: Body<A2c['motion_request']>): void;
  onClick?(e: ClickEvent): void;
  /** `reason` is agentd's `/speech/cancel` one. */
  onSpeechCancelled?(speechId: string, reason: string): void;
  /** At a drop, `interrupted` `connection_lost` for each speech still open. */
  onPlayback?(body: Body<A2c['playback']>): void;
  /** With it the hello lists `surfaces`. */
  onSurfaceTrack?(e: SurfaceTrackEvent): void;
  onDrop?(d: DropEvent): void;
  onDragBegin?(): void;
  /** A drag of hers ended at `at`, in global points; `excludedPids` are her renderer's and this shell's. */
  onDragRelease?(at: { x: number; y: number }, excludedPids: readonly number[]): void;
  onReaction?(trigger: ReactionTrigger): void;
  onGarments?(m: Body<A2c['garments']>): void;
  onPoseState?(s: PoseState): void;
  onCameraGesture?(g: CameraGesture): void;
  /** Each one after its `down`. */
  onRightDrag?(e: RightDragEvent): void;
  touchSettings?(): TouchSettings;
  /** config.json `sound_output_device`; empty: the system's default. */
  soundOutput?(): string;
  /** The models a character wears as a look. The renderer shows such a package in her place and names it; everything past the link names her. */
  worn?: {
    /** Who wears the package `id`; null for a character's own. */
    by(id: string): string | null;
    /** `model` of `character` does not load: she is to have her own look. `restart`: no renderer runs, or one that shows someone else. */
    lost(character: string, model: string, failure: Failure, restart: boolean): void;
  };
  /** The character when `hello.character` is omitted or empty. */
  defaultCharacter?: () => string | null;
}

class Connection {
  readonly socket: Socket;
  hello: AvatarHello | null = null;
  watchdog: Watchdog | null = null;
  /** `rejected type=…` lines, at most one a minute each. */
  readonly lines = new LineLimiter();
  /** Request ids are numbered per connection. */
  nextReq = 1;
  placement: A2c['placement'] | null = null;
  pipeline: A2c['pipeline'] | null = null;
  stats: (Stats & { at: number; target_fps: number | null; render_scale: number | null }) | null = null;
  readonly body = new AvatarBody();
  bodyState: BodyState | null = null;
  windowNumber: number | null = null;
  dragging = false;
  /** Between a `right_drag` `down` and its `up`. */
  rightHeld = false;
  /** Her window takes the mouse. */
  pointerOnHer = false;
  /** The rects last given to sendPassThrough. */
  passThrough: Box[] = [];
  /** When the last `camera.live` sample went out, and the newest one waiting for its turn. */
  cameraLiveAt = -Infinity;
  cameraLivePending: C2a['set_render'] | null = null;
  /** A `set_placement` is out and not answered, and what was asked since, which goes out as one then. */
  placing = false;
  placeNext: { place: PlacementAsk; asked: ((r: CommandResult) => void)[] } | null = null;
  /** `turn_generation` of each behavior whose last receipt was not terminal. */
  readonly openBehaviors = new Map<string, number>();
  /** The last `playback` of each speech `started` and not yet ended. */
  readonly openSpeech = new Map<string, { clause_id: string | null; sample: number; rate: number }>();
  /** Lines not yet handed to the socket; one with a `key` replaces the queued one of that key. */
  out: { line: string; key: string | null; bytes: number }[] = [];
  outBytes = 0;
  constructor(socket: Socket) {
    this.socket = socket;
  }
  lists(capability: string): boolean {
    return this.hello?.capabilities.includes(capability) === true;
  }
}

const now = () => performance.now() / 1000;
const sittingOrWalking = ({ bodyState }: Connection) => ['seat', 'window_seat', 'walk'].includes(bodyState?.holder ?? '');
const sameTable = (a: Record<string, boolean>, b: Record<string, boolean>) =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => b[k] === v);
/** The largest rect protocol/C3-host-ipc/messages/rect.json takes, around the main screen's corner. */
const EVERYWHERE: Box[] = [{ x: -50_000, y: -50_000, w: 100_000, h: 100_000 }];

/** The reason of the look and character events for a link that dropped. */
const lost = (why: string) => (why === 'disconnected' ? 'connection_lost' : why);

/** `m` without `v` and `type`. */
function body<M extends A2cMessage>({ v: _v, type: _type, ...rest }: M): Body<M> {
  return rest;
}

/** A play the user asked for, through playAction, playListed or playChain. */
interface SentPlay {
  playId: string;
  /** The action's id, or the chain's start. */
  id: string;
  /** `ActionProgress`'s. */
  rate: number;
  shift: number;
  part: [number, number] | null;
  /** Sends it, again with the same id; false when it is not sent. */
  send(): boolean;
  /** A `busy` answer is asked again with the same id until then, while no newer play was sent. */
  until: number;
  /** The wait before it is asked again, and the `busy` answer held back meanwhile. */
  retry: ReturnType<typeof setTimeout> | null;
  busy: A2c['action_played'] | null;
  /** Ends the wait for the dance it plays to be made; null once it is on the line. */
  baking: AbortController | null;
  /** playAction's, `sent` told once it is on the line; null for a queue play or a chain, whose answers come as messages. */
  waiter: { sent(): void; resolve(): void; reject(e: Error): void } | null;
}

/** A command until its `ack`, or with `reply` until a message of these types with its `req`, which follows an ok `ack` unless
 *  she is `unacked`. */
interface OpenRequest {
  type: string;
  reply?: readonly A2cMessage['type'][];
  acked: boolean;
  unacked: boolean;
  timer: ReturnType<typeof setTimeout>;
  done?(r: CommandResult, answer: A2cMessage | null): void;
}

export class HostLink {
  private readonly options: LinkOptions;
  private server: Server | null = null;
  /** The handshaken connection, and one that has not said hello yet. */
  private conn: Connection | null = null;
  private candidate: Connection | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  /** `now()` at the last tick; null until the first tick of the running timer. */
  private lastTickAt: number | null = null;
  /** This process's CPU time at the last tick, all its threads: a hold that used little of it waited for something else. */
  private lastTickCpu = process.cpuUsage();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private rendererRunning = false;
  /** `now()` at the last rendererStarted, for the watchdog's startup grace. */
  private rendererStartedAt: number | null = null;
  private listeners = new Set<(e: LinkEvent) => void>();
  listening = false;
  /** Why a unix start did not listen: `pipe_in_use` when another process holds the socket, else `link_start_failed`. */
  startFailure: Failure | null = null;
  private readonly requests = new Map<number, OpenRequest>();
  /** Kept across reconnects, as the next three. */
  hidden = false;
  private allThrough = false;
  private driven = false;
  private acting = false;
  private followed = false;
  /** She dances for the user or follows a video: nothing disturbs her. */
  performing = false;
  /** `user_dances` as agentd is told it. */
  private dances = false;
  private systemPaused = false;
  currentCharacter: string | null = null;
  currentAppearance: string | null = null;
  /** The package the renderer shows the current character in: her own, or the model she wears. */
  private shownPackage: string | null = null;
  /** Her appearances and outfit layers as she last reported them; none while she wears a model. */
  appearances: AppearanceOption[] = [];
  layers: LayerOption[] = [];
  hiddenLayers: string[] = [];
  /** The last list without an error per character; dropped with the link. */
  private latestActions = new Map<string, Actions>();
  /** Whose package is loading: a list before the answer may still be the old package's. */
  private loading: string | null = null;
  private listWaiters = new Set<{ character: string; notReady: boolean; resolve(a: Actions): void; reject(e: Error): void }>();
  /** Each play sent, by `play_id`, until her first answer to it that is not a `busy` asked again; the newest last. */
  private readonly sent = new Map<string, SentPlay>();
  /** The sent play that reported `started`, until a final `action_played` of it; `stopping` once a `stop_action` went. */
  private live: { playId: string; id: string; rate: number; shift: number; part: [number, number] | null; stopping: boolean } | null = null;
  /** Plays stopAction gave up before any answer to them: a `started` of one is stopped, until a final answer. */
  private readonly abandoned = new Set<string>();
  /** What onUserPlay told last. */
  private told = false;
  /** Her last progress of the play shown; null once it ended or before she reports one. */
  actionProgress: ActionProgress | null = null;
  private playCounter = 0;

  constructor(options: LinkOptions) {
    this.options = options;
  }

  get path(): string { return this.options.path; }
  get connected(): boolean { return this.conn !== null; }
  get hello(): AvatarHello | null { return this.conn?.hello ?? null; }
  get capabilities(): string[] { return this.hello?.capabilities ?? []; }
  /** A speech she reported `started` on the current connection has not ended. */
  get speaking(): boolean { return (this.conn?.openSpeech.size ?? 0) > 0; }
  get lastPipeline(): Connection['pipeline'] { return this.conn?.pipeline ?? null; }
  get lastStats(): Connection['stats'] { return this.conn?.stats ?? null; }
  get lastPlacement(): A2c['placement'] | null { return this.conn?.placement ?? null; }
  /** Her window's last `window_frame` in global points. */
  get avatarFrame(): Box | null { return this.conn?.body.frame ?? null; }
  get avatarWindowNumber(): number | null { return this.conn?.windowNumber ?? null; }
  /** Her hit capsules' bounding box in global points. */
  get avatarBodyBox(): Box | null { return this.conn?.body.box ?? null; }
  get appearanceSwitching(): boolean { return this.asked('set_appearance'); }
  get layersSwitching(): boolean { return this.asked('set_layers'); }
  get characterSwitching(): boolean { return this.asked('set_character'); }
  private asked(type: string): boolean { return [...this.requests.values()].some((r) => r.type === type); }
  /** A click where the pointer is now goes to her. */
  get pointerOnHer(): boolean { return this.conn?.pointerOnHer === true; }

  /** 临时全部点穿: `pass_through` covers every screen while on; a drag under way goes on. */
  get clickThroughAll(): boolean { return this.allThrough || this.driven; }
  set clickThroughAll(on: boolean) {
    this.allThrough = on;
    this.sendPassThrough(this.conn?.passThrough ?? []);
  }
  /** Turns the user's own choice, also while a program's game holds it on. */
  toggleClickThrough(): boolean { return (this.clickThroughAll = !this.allThrough); }

  /** A program plays a game with the user's pointer: clickThroughAll holds meanwhile. */
  set gameDriven(on: boolean) {
    if (on === this.driven) return;
    this.driven = on;
    this.sendPassThrough(this.conn?.passThrough ?? []);
  }

  /** She acts for the user in collaboration: the pointer goes through her, as with clickThroughAll. */
  get actingThrough(): boolean { return this.acting; }
  set actingThrough(on: boolean) {
    if (on === this.acting) return;
    this.acting = on;
    this.sendPassThrough(this.conn?.passThrough ?? []);
  }

  /** She follows a video live. The pointer goes through her: a click would play a reaction over the pose. */
  set following(on: boolean) {
    if (on === this.followed) return;
    this.followed = on;
    this.sendPassThrough(this.conn?.passThrough ?? []);
    this.settlePerforming();
  }

  private settlePerforming(told = false): void {
    const { shown } = this, dance = shown !== null && isDance(shown.id) && this.sent.get(shown.playId)?.baking == null;
    const state = this.conn?.bodyState;
    const dances = this.conn !== null && (dance || state?.user_dances === true), turned = dances !== this.dances;
    this.dances = dances;
    const on = dances || this.conn !== null && this.followed, changed = on !== this.performing;
    this.performing = on;
    // agentd knows of a follow by itself: it gave her to the video.
    if (state && (told || turned)) this.options.onBodyState?.(dances ? { ...state, user_dances: true, holder: state.holder ?? 'user' } : state);
    if (changed) this.emit({ kind: 'performing' });
  }

  /** The handshaken connection when she lists `capability`; null otherwise. */
  private listing(capability: string): Connection | null {
    return this.conn?.lists(capability) ? this.conn : null;
  }

  on(listener: (e: LinkEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Listens (unix) or lets rendererStarted dial (pipe); a unix start that fails leaves `startFailure` set. */
  async start(): Promise<void> {
    try {
      if (this.options.transport === 'unix') await this.listen();
      this.listening = true;
    } catch (e) {
      const detail = errorText(e);
      const code = (e as NodeJS.ErrnoException).code === 'EADDRINUSE' ? 'pipe_in_use' : 'link_start_failed';
      this.startFailure = { code, ...(detailOf(detail) !== undefined && { detail }) };
      this.options.log(`host link not listening: ${code}: ${detail}`);
    }
  }

  /** A renderer process was spawned. */
  rendererStarted(): void {
    this.rendererRunning = true;
    this.rendererStartedAt = now();
    if (this.options.transport === 'pipe') this.dial();
  }

  rendererStopped(): void {
    this.rendererRunning = false;
  }

  /** Remember her look across a reconnect, but only while she is still installed. */
  rosterChanged(characters: readonly { id: string }[]): void {
    if (this.currentCharacter === null || characters.some((c) => c.id === this.currentCharacter)) return;
    this.currentCharacter = this.shownPackage = this.currentAppearance = null;
    this.appearances = [];
    this.layers = [];
    this.hiddenLayers = [];
  }

  private wearer(id: string): string { return this.options.worn?.by(id) ?? id; }

  /** The package whose body `character` has: a motion, a dance and a preview are of a body, not of who she is. */
  dressed(character: string): string {
    return character === this.currentCharacter && this.shownPackage !== null ? this.shownPackage : character;
  }

  /** The renderer launched as the package `id` failed before or after its hello, so a switch waiting for its hello ends at once. */
  rendererFailed(id: string, { code, detail }: Failure): void {
    const character = this.wearer(id);
    if (character !== id && PACKAGE_CODES.has(code)) return this.options.worn!.lost(character, id, { code, ...(detail !== undefined && { detail }) }, true);
    this.emit({ kind: 'character', event: { kind: 'failed', id: character, reason: code, ...(detail !== undefined && { detail }) } });
  }

  stop(): void {
    this.rendererRunning = false;
    for (const c of [this.conn, this.candidate]) if (c) this.close(c, 'stop');
    this.server?.close();
    this.listening = false;
  }

  private async listen(): Promise<void> {
    const path = this.options.path;
    if (Buffer.byteLength(path) > MAX_SOCKET_PATH) throw new Error(i18n.t('appCommon:child.linkPathTooLong', { max: MAX_SOCKET_PATH, path }));
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // A symlinked or foreign socket directory would let another user reach or replace the socket.
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.uid !== process.getuid?.()) throw new Error(i18n.t('appMain:link.socketDirUnsafe', { dir }));
    if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
    rmSync(path, { force: true });
    const server = createServer((socket) => this.accept(socket));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', (e) => this.options.log(`host link server error: ${e.message}`));
    this.server = server;
  }

  /** Dials the renderer's pipe, again every LINK_TIMING.reconnect until it is there. */
  private dial(): void {
    if (!this.rendererRunning || this.conn || this.candidate) return;
    const refused = () => this.redial();
    const socket = connect(this.options.path, () => {
      socket.off('error', refused);
      this.accept(socket);
    }).once('error', refused);
  }

  private redial(): void {
    if (this.options.transport !== 'pipe' || !this.rendererRunning || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.dial();
    }, LINK_TIMING.reconnect * 1000);
  }

  private accept(socket: Socket): void {
    if (this.candidate) this.close(this.candidate, 'replaced before hello');
    const c = new Connection(socket);
    this.candidate = c;
    this.options.log('avatar connected');
    const reader = new LineReader(MAX_LINE - 1, (line) => this.line(c, line), () => this.close(c, `a line is longer than ${MAX_LINE} bytes`));
    socket.on('data', (chunk: Buffer) => reader.push(chunk));
    socket.on('drain', () => this.flush(c));
    socket.on('error', (e) => this.close(c, `read: ${e.message}`));
    socket.on('close', () => this.close(c, 'EOF'));
  }

  private line(c: Connection, line: string): void {
    if (this.conn !== c && this.candidate !== c) return;
    const m = decodeLine(line);
    if (m === null) return;
    // A message the handler cannot use is dropped, not the link.
    try {
      if (isA2c(m)) this.handle(m, c);
      else this.rejected(m, a2cProblem(m), c);
    } catch (e) {
      this.options.log(`rejected type=${m.type} why=${errorText(e)}`);
    }
  }

  private emit(e: LinkEvent): void {
    for (const l of [...this.listeners]) l(e);
  }

  private rejected(m: { type: string }, why: string | null, c: Connection): void {
    const text = `type=${m.type} why=${why}`, line = c.lines.pass(text, `rejected ${text}`, Date.now());
    if (line !== null) this.options.log(line);
    this.options.recordError?.({ component: 'renderer-link', code: 'host_message_rejected', message: text });
  }

  private handle(received: A2cMessage, c: Connection): void {
    if (c.hello === null) {
      // The first message must be the hello.
      if (received.type === 'hello') this.handshake(received, c);
      return;
    }
    const m = 'character' in received && typeof received.character === 'string' ? { ...received, character: this.wearer(received.character) } as A2cMessage : received;
    const o = this.options;
    c.body.message(m);
    switch (m.type) {
      case 'heartbeat': c.watchdog?.heartbeat(m, now()); break;
      case 'stats': c.stats = { ...m, at: Date.now(), target_fps: c.pipeline?.fps.target ?? null, render_scale: c.pipeline?.render.scale ?? null }; break;
      case 'pipeline': c.pipeline = m; break;
      case 'window_frame': c.windowNumber = m.window_number > 0 ? m.window_number : null; break;
      case 'drag':
        if (m.phase !== 'move') c.dragging = m.phase === 'begin';
        if (m.phase === 'begin') o.onDragBegin?.();
        if (m.phase === 'end' && m.x !== undefined && m.y !== undefined) o.onDragRelease?.({ x: m.x, y: m.y }, [c.hello.pid, o.pid]);
        break;
      case 'behavior_receipt':
        if (TERMINAL_BEHAVIOR_PHASES.includes(m.phase)) c.openBehaviors.delete(m.behavior_id);
        else c.openBehaviors.set(m.behavior_id, m.turn_generation);
        o.onBehaviorReceipt?.(body(m));
        break;
      case 'motion_state': o.onMotionState?.(body(m)); break;
      case 'body_state': {
        const held = sittingOrWalking(c);
        c.bodyState = body(m);
        this.settlePerforming(true);
        if (held && !sittingOrWalking(c)) {
          const play = this.newest;
          if (play?.busy) this.retryPlay(play);
        }
        break;
      }
      case 'body_action': o.onBodyAction?.(body(m)); break;
      case 'unit_state': o.onUnitState?.(body(m)); break;
      case 'motion_request': o.onMotionRequest?.(body(m)); break;
      case 'placement': c.placement = m; break;
      case 'ack': this.handleAck(m); break;
      case 'mod_settings':
        if (m.req !== null) this.handleReply(m);
        else if (m.turned !== undefined) {
          const model = this.shownPackage === m.character ? null : this.shownPackage;
          this.emit({ kind: 'modSettings', event: { character: m.character, appearance: model ?? m.appearance,
            values: Object.fromEntries(m.turned.map((id) => [id, m.values[id]!])) } });
        }
        break;
      case 'captured': case 'captured_looks': case 'character_change_failed':
      case 'appearance_change_failed': case 'layers_change_failed': case 'action_switches':
        this.handleReply(m);
        break;
      // What she shows counts after the timeout too.
      case 'character_changed': if (!this.handleReply(m)) this.showsCharacter(m, true); break;
      case 'appearance_changed':
        this.handleReply(m);
        this.currentAppearance = m.id;
        this.emit({ kind: 'appearance', event: { kind: 'changed', id: m.id } });
        break;
      case 'layers_changed': if (!this.handleReply(m)) this.showsLayers(m.hidden); break;
      case 'actions': this.handleActions(m); break;
      case 'action_played':
        if (!this.handlePlayed(m)) return;
        o.onActionPlayed?.(body(m));
        break;
      case 'action_progress': {
        const shown = this.shown;
        if (m.play_id === shown?.playId) {
          this.setProgress({ playId: shown.playId, id: shown.id, t: m.t_s, duration: m.duration_s, paused: m.paused, rate: shown.rate, shift: shown.shift, part: shown.part });
        }
        break;
      }
      case 'click':
        if (m.button === 'left' && m.count === 2) o.onClick?.({ kind: 'double' });
        else if (c.body.frame) {
          const at = { x: c.body.frame.x + m.x, y: c.body.frame.y + m.y };
          o.onClick?.(m.button === 'right' ? { kind: 'right', at } : { kind: 'left', at, region: m.region ?? null });
        }
        break;
      case 'speech_cancelled': o.onSpeechCancelled?.(m.speech_id, SPEECH_CANCEL_REASONS[m.reason]!); break;
      case 'playback':
        if (m.state === 'ended' || m.state === 'interrupted' || m.state === 'failed') c.openSpeech.delete(m.speech_id);
        else if (m.state === 'started' || c.openSpeech.has(m.speech_id)) c.openSpeech.set(m.speech_id, m);
        o.onPlayback?.(body(m));
        break;
      case 'track_surface':
        o.log(`track_surface track_id=${m.track_id}`);
        o.onSurfaceTrack?.({ kind: 'track', trackId: m.track_id, windowId: m.window_id, generation: m.generation ?? null });
        break;
      case 'untrack_surface':
        o.log(`untrack_surface track_id=${m.track_id}`);
        o.onSurfaceTrack?.({ kind: 'untrack', trackId: m.track_id });
        break;
      case 'attach':
        o.log(`attach track_id=${m.track_id}`);
        o.onSurfaceTrack?.({ kind: 'attach', trackId: m.track_id, windowId: m.window_id ?? null });
        break;
      case 'drop': o.onDrop?.({ items: m.items, x: m.x, y: m.y, truncated: m.truncated === true }); break;
      case 'reaction': if (m.phase === 'began') o.onReaction?.(m.trigger); break;
      case 'garments':
        if (m.character === this.currentCharacter) o.onGarments?.({ ...body(m), appearance: this.shownPackage === m.character ? m.appearance : this.shownPackage ?? m.appearance });
        break;
      case 'pose_state':
        o.log(`pose_state character=${m.character} id=${m.id} locked=${m.locked}`);
        o.onPoseState?.({ character: m.character, id: m.id });
        break;
      case 'camera_gesture': o.onCameraGesture?.({ phase: m.phase, dx: m.dx, dy: m.dy, zoom: m.zoom, size: m.size, rise: m.rise }); break;
      case 'right_drag':
        // A press the renderer before this one began has no `down` here.
        if (m.phase !== 'down' && !c.rightHeld) break;
        c.rightHeld = m.phase !== 'up';
        o.onRightDrag?.({ phase: m.phase, at: { x: m.x, y: m.y } });
        break;
      case 'pointer': c.pointerOnHer = m.on_her; break;
    }
    this.emit({ kind: 'message', message: m });
  }

  private handshake(hello: AvatarHello, c: Connection): void {
    // The connected renderer keeps the link until its connection closes.
    if (this.conn) return this.close(c, 'refused: a renderer is connected');
    this.candidate = null;
    const fallback = helloFallback(hello);
    if (fallback !== null && this.wearer(fallback.requested) !== fallback.requested) {
      const { requested, ...failure } = fallback;
      this.close(c, `the model ${requested} did not load`);
      return this.options.worn!.lost(this.wearer(requested), requested, failure, true);
    }
    this.conn = c;
    c.hello = hello;
    c.watchdog = new Watchdog(now(), this.rendererStartedAt);
    this.shownPackage = hello.character || this.options.defaultCharacter?.() || null;
    const character = this.currentCharacter = this.shownPackage && this.wearer(this.shownPackage);
    this.write(c, companionHello(this.options.pid, this.options.build, this.options.onSurfaceTrack !== undefined));
    if (this.hidden) this.command(c, { v: 1, type: 'set_visible', visible: false });
    else this.options.onAvatarShown?.();
    this.syncLinkTimers();
    this.fpsSettingsChanged();
    this.touchSettingsChanged();
    this.soundOutputChanged();
    if (this.clickThroughAll || this.acting || this.followed) this.sendPassThrough([]);
    this.settlePerforming();
    this.options.log(`hello character=${character ?? ''} capabilities=${hello.capabilities.join(',')}`);
    if (fallback !== null) this.options.log(`hello fallback requested=${fallback.requested} code=${fallback.code} detail=${fallback.detail ?? ''}`);
    this.emit({ kind: 'hello', hello });
    if (character === null) return;
    this.emit({ kind: 'character', event: { kind: 'current', id: character, ...(fallback !== null && { fallback }) } });
    this.reportLooks(hello, character, true);
    // The launch arguments carried the sets of the character asked for, not of the one shown in its place.
    if (fallback === null) return;
    for (const [appearance, values] of Object.entries(this.options.remembered?.modSettings(character) ?? {})) {
      this.setModSettings(character, appearance, values)
        .catch((e: Error) => this.options.log(`set_mod_settings appearance=${appearance} at hello failed: ${e.message}`));
    }
  }

  /** Her appearance and layer lists, as a hello or `character_changed` reports them. */
  private reportLooks(m: A2c['hello' | 'character_changed'], character: string, atHello: boolean): void {
    const model = this.shownPackage === character ? null : this.shownPackage;
    const current = this.currentAppearance = model ?? m.appearance ?? null, options = this.appearances = model === null ? m.appearances ?? [] : [];
    this.emit({ kind: 'appearance', event: { kind: 'list', character, current, options, atHello } });
    const layers = this.layers = m.layers ?? [], hidden = this.hiddenLayers = m.hidden_layers ?? [];
    this.emit({ kind: 'layers', event: { kind: 'list', character, layers, hidden } });
  }

  /** She shows `m.id`, `late` when the `set_character` had timed out. */
  private showsCharacter(m: A2c['character_changed'], late: boolean): void {
    this.shownPackage = m.id;
    const id = this.currentCharacter = this.wearer(m.id);
    this.emit({ kind: 'character', event: { kind: late ? 'lateChanged' : 'changed', id } });
    this.reportLooks(m, id, false);
  }

  private showsLayers(hidden: string[]): void {
    this.hiddenLayers = hidden;
    this.emit({ kind: 'layers', event: { kind: 'changed', hidden } });
  }

  private close(c: Connection, reason: string): void {
    const wasActive = this.conn === c;
    if (this.candidate === c) this.candidate = null;
    else if (wasActive) this.conn = null;
    else return;
    c.socket.destroy();
    this.options.log(`avatar disconnected: ${reason}`);
    // What she had open ends as connection_lost.
    for (const [id, generation] of c.openBehaviors) {
      this.options.onBehaviorReceipt?.({ behavior_id: id, phase: 'cancelled', reason: 'connection_lost', at_ms: Date.now(), turn_generation: generation });
    }
    for (const [speech_id, { clause_id, sample, rate }] of c.openSpeech) {
      this.options.onPlayback?.({ speech_id, clause_id, state: 'interrupted', reason: 'connection_lost', sample, rate });
    }
    if (wasActive) {
      this.latestActions.clear();
      const plays = [...this.sent.values()];
      this.sent.clear();
      this.live = null;
      this.abandoned.clear();
      this.settlePlay();
      for (const p of plays) {
        clearTimeout(p.retry ?? undefined);
        p.baking?.abort();
        p.waiter?.reject(disconnected());
      }
      for (const w of this.listWaiters) w.reject(disconnected());
      this.listWaiters.clear();
      this.appearances = [];
      this.layers = [];
      this.hiddenLayers = [];
      const requests = [...this.requests.values()];
      this.requests.clear();
      for (const r of requests) {
        clearTimeout(r.timer);
        // stop() closes on quit, where a failure would make the caller restart her.
        if (reason !== 'stop') r.done?.({ ok: false, reason: 'disconnected' }, null);
      }
      this.syncLinkTimers();
      this.emit({ kind: 'lost', reason });
    }
    this.redial();
  }

  private tick(): void {
    const at = now(), gap = this.lastTickAt === null ? 0 : at - this.lastTickAt, c = this.conn;
    this.lastTickAt = at;
    const late = gap - LINK_TIMING.tick, { user, system } = process.cpuUsage(this.lastTickCpu);
    this.lastTickCpu = process.cpuUsage();
    if (late > TICK_LATE && this.options.doing) {
      this.options.log(`main loop held ${Math.round(late * 1000)} ms, CPU ${Math.round((user + system) / 1000)} ms, last call ${this.options.doing()}`);
    }
    if (!c?.watchdog) return;
    if (gap > TICK_STALL) {
      c.watchdog.reset(at);
      return this.options.log(`watchdog clock reset after a main-loop stall of ${gap.toFixed(1)} s`);
    }
    const reason = c.watchdog.check(at);
    if (reason === null) return;
    // One kill per connection.
    c.watchdog = null;
    const { pid } = c.hello!;
    this.options.log(`watchdog kill pid=${pid} reason=${reason}`);
    this.emit({ kind: 'watchdog', pid, reason });
  }

  /** Lines wait while the socket is backed up; a newer `surfaces`, `window_play` or `surface` of one track
   *  replaces the waiting one, and over MAX_OUTPUT waiting closes the connection. */
  private write(c: Connection, m: C2aMessage): boolean {
    let line: string;
    try {
      // capture_looks names the package it draws.
      line = encodeLine('character' in m && typeof m.character === 'string' && m.type !== 'capture_looks' ? { ...m, character: this.dressed(m.character) } : m);
    } catch (e) {
      this.options.log(errorText(e));
      slip(e);
      return false;
    }
    const key = ['surfaces', 'window_play'].includes(m.type) ? m.type
      : m.type === 'surface' ? `surface:${m.track_id}` : null;
    const replaced = key === null ? -1 : c.out.findIndex((q) => q.key === key);
    if (replaced >= 0) c.outBytes -= c.out.splice(replaced, 1)[0]!.bytes;
    const bytes = Buffer.byteLength(line);
    if (c.outBytes + c.socket.writableLength + bytes > MAX_OUTPUT) {
      this.close(c, 'outgoing buffer full');
      return false;
    }
    c.out.push({ line, key, bytes });
    c.outBytes += bytes;
    this.flush(c);
    return true;
  }

  private flush(c: Connection): void {
    while (c.out.length > 0 && !c.socket.writableNeedDrain && !c.socket.destroyed) {
      const next = c.out.shift()!;
      c.outBytes -= next.bytes;
      c.socket.write(next.line);
    }
  }

  /** Sends `m` with the next `req`. `done` gets her `ack`, or with `reply` the message of those types and its `req`; `timeout`
   *  after `wait` s, or `disconnected` when the link drops. */
  private command(c: Connection, m: Command, done?: OpenRequest['done'], wait: number = LINK_TIMING.ack, reply?: OpenRequest['reply'], unacked = false): boolean {
    const req = c.nextReq++;
    const timer = this.after(wait, () => {
      this.requests.delete(req);
      this.options.log(`timeout type=${m.type} req=${req}`);
      done?.({ ok: false, reason: 'timeout' }, null);
    });
    this.requests.set(req, { type: m.type, reply, acked: false, unacked, timer, done });
    return this.write(c, { ...m, req });
  }

  /** command() as a promise of the `reply` message; `refused` makes the failure of the `ack`'s error, `timeout` or `disconnected`. */
  private request<T extends A2cMessage['type']>(c: Connection, m: Command, reply: T, wait: number, refused: (why: string) => Error): Promise<Body<A2c[T]>> {
    return new Promise((resolve, reject) => {
      this.command(c, m, (r, answer) => (r.ok ? resolve(body(answer as A2c[T] & A2cMessage) as Body<A2c[T]>) : reject(refused(r.reason))), wait, [reply]);
    });
  }

  private settle(req: number, open: OpenRequest, r: CommandResult, answer: A2cMessage): void {
    clearTimeout(open.timer);
    this.requests.delete(req);
    if (!r.ok) this.options.log(`ack type=${open.type} req=${req} error=${r.reason}`);
    open.done?.(r, answer);
  }

  private handleAck(m: A2c['ack']): void {
    const open = this.requests.get(m.req);
    if (!open || open.acked) return;
    if (m.ok && open.reply !== undefined) open.acked = true;
    else this.settle(m.req, open, m.ok ? { ok: true } : { ok: false, reason: m.error ?? '' }, m);
  }

  /** Ends the request `m` names; false when none is open for it, as after its timeout, or for her own `mod_settings` report. */
  private handleReply(m: A2cMessage & { req: number | null }): boolean {
    if (m.req === null) return false;
    const open = this.requests.get(m.req);
    if (!open?.reply?.includes(m.type) || !(open.acked || open.unacked)) {
      this.options.log(`${m.type} req=${m.req} ignored: no request for it is open`);
      return false;
    }
    this.options.log(`${m.type} req=${m.req}`);
    this.settle(m.req, open, { ok: true }, m);
    return true;
  }

  /** `fps()` changed, or the tier: `paused` while hidden or paused. */
  fpsSettingsChanged(): void {
    if (this.conn) this.command(this.conn, fpsTier({ paused: this.systemPaused || this.hidden, ...this.options.fps() }));
  }

  /** Lock or sleep; kept for the next connection. */
  setSystemPaused(paused: boolean): void {
    this.systemPaused = paused;
    this.syncLinkTimers();
    this.fpsSettingsChanged();
  }

  /** `rect` in window points, null without a target window; false without an avatar. */
  sendPointAt(nudgeId: string, rect: Box | null): boolean {
    return this.send({ v: 1, type: 'point_at', nudge_id: nudgeId, kind: 'alert', rect });
  }

  private syncLinkTimers(): void {
    const connected = this.conn !== null;
    if (connected && this.tickTimer === null) {
      this.lastTickAt = null;
      this.tickTimer = setInterval(() => this.tick(), LINK_TIMING.tick * 1000);
    } else if (!connected) {
      clearInterval(this.tickTimer ?? undefined);
      this.tickTimer = null;
    }
  }

  /** Sends to the handshaken avatar; false without one. */
  send(m: C2aMessage): boolean {
    return this.conn !== null && this.write(this.conn, m);
  }

  /** False when no avatar has completed the handshake, so the caller stops it by signal. */
  sendQuit(reason: string): boolean {
    if (reason === 'restart') this.emit({ kind: 'restarting' });
    return this.send({ v: 1, type: 'quit', reason });
  }

  stopSpeech(turnGeneration?: number): boolean {
    return this.send({ v: 1, type: 'stop_speech', reason: 'barge_in', turn_generation: turnGeneration });
  }

  /** Kept for the next connection; false when not sent. `leave`: hidden, she leaves with her effect first, for which she is not paused. */
  setVisible(visible: boolean, send = true, leave = false): boolean {
    this.hidden = !visible;
    if (!visible) this.emit({ kind: 'hidden' });
    this.syncLinkTimers();
    if (!send || this.conn === null) return false;
    this.command(this.conn, { v: 1, type: 'set_visible', visible, ...(leave && { leave }) }, (r) => { if (visible && r.ok) this.options.onAvatarShown?.(); });
    if (!leave) this.fpsSettingsChanged();
    return true;
  }

  /** Before a quit after which no one is drawn: she leaves with her effect, and the shell does not count her as hidden. */
  leave(): void {
    if (this.conn !== null && !this.hidden) this.command(this.conn, { v: 1, type: 'set_visible', visible: false, leave: true });
  }

  /** One is out at a time: what is asked before her answer goes out as one after it, with the newest of each value, and
   *  each of those asks gets that one's result. False without an avatar. */
  sendSetPlacement(place: PlacementAsk, onResult: (r: CommandResult) => void = () => {}): boolean {
    const c = this.conn;
    if (c === null) return false;
    if (c.placing) {
      c.placeNext = { place: { ...c.placeNext?.place, ...place }, asked: [...c.placeNext?.asked ?? [], onResult] };
      return true;
    }
    c.placing = true;
    return this.command(c, { v: 1, type: 'set_placement', ...place }, (r) => {
      const next = c.placeNext;
      c.placing = false;
      c.placeNext = null;
      if (next) {
        const told = (result: CommandResult) => next.asked.forEach((asked) => asked(result));
        if (!this.sendSetPlacement(next.place, told)) told({ ok: false, reason: 'disconnected' });
      }
      onResult(r);
    });
  }

  /** Waits while the avatar restarts for her hello, at most LINK_TIMING.relink seconds. */
  linked(): Promise<void> {
    if (this.connected) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(disconnected());
      }, LINK_TIMING.relink * 1000);
      const off = this.on((e) => {
        if (e.kind !== 'hello') return;
        clearTimeout(timer);
        off();
        resolve();
      });
    });
  }

  private handleActions(m: Actions): void {
    if (m.character === this.loading && m.error !== 'not_ready') return;
    if (m.error === undefined) this.latestActions.set(m.character, m);
    for (const w of this.listWaiters) {
      if (w.character !== m.character) continue;
      if (m.error === 'not_ready') w.notReady = true;
      else if (m.error === undefined) w.resolve(m);
      else w.reject(new ActionFailure('failed', m.error === 'too_large' ? i18n.t('appMain:link.listTooLong') : i18n.t('appMain:link.notSaved')));
    }
    const stored = m.error === undefined ? this.options.remembered?.switches() : null;
    if (stored) this.saveSwitches(m.character, stored).catch((e: unknown) => this.options.log(`switches of ${m.character} not sent: ${errorText(e)}`));
  }

  private retryPlay(play: SentPlay): void {
    clearTimeout(play.retry ?? undefined);
    play.retry = null;
    if (play.send()) play.busy = null;
    else {
      this.giveUp(play, rejected('busy'));
      this.settlePlay();
    }
  }

  /** False while a queue play's or a chain's `busy` answer is held back: it comes once the play is given up. */
  private handlePlayed(m: A2c['action_played']): boolean {
    if (this.abandoned.has(m.play_id)) {
      if (m.phase === 'started') this.send({ v: 1, type: 'stop_action', play_id: m.play_id });
      else this.abandoned.delete(m.play_id);
    }
    const play = this.sent.get(m.play_id);
    if (play !== undefined && play === this.newest && m.phase === 'rejected' && m.reason === 'busy' && Date.now() < play.until) {
      play.busy = m;
      // Her body_state will tell us when she stands. Keep the same last attempt at the deadline.
      const retry = () => this.retryPlay(play);
      play.retry = this.conn && sittingOrWalking(this.conn) ? setTimeout(retry, play.until - Date.now()) : this.after(LINK_TIMING.playRetry, retry);
      return play.waiter !== null;
    }
    if (play !== undefined) {
      this.sent.delete(m.play_id);
      if (m.phase === 'started') this.live = { playId: m.play_id, id: play.id, rate: play.rate, shift: play.shift, part: play.part, stopping: false };
      this.settlePlay();
      if (m.phase === 'rejected') play.waiter?.reject(rejected(m.reason ?? ''));
      else play.waiter?.resolve();
    } else if (m.play_id === this.live?.playId && m.phase !== 'started') {
      this.live = null;
      this.settlePlay();
    }
    return true;
  }

  private setProgress(progress: ActionProgress | null): void {
    this.actionProgress = progress;
    this.emit({ kind: 'actionProgress', progress });
  }

  /** The action of the play shown; null when none is. */
  get playingAction(): string | null { return this.shown?.id ?? null; }

  /** Each play sent and not answered yet, and the one she plays; `stopAction(playId)` ends any of them. */
  get livePlays(): { playId: string; id: string }[] {
    const sent = [...this.sent.values()].map(({ playId, id }) => ({ playId, id }));
    return this.live === null ? sent : [this.live, ...sent];
  }

  /** A play other than `playId` was sent and has not started. */
  playWaits(playId: string): boolean {
    return [...this.sent.keys()].some((id) => id !== playId);
  }

  /** The newest play sent until her answer to it, else the one she plays, else one whose dance is being made. */
  private get shown(): Pick<SentPlay, 'playId' | 'id' | 'rate' | 'shift' | 'part'> | null {
    const newest = this.newest;
    return newest !== undefined && newest.baking === null ? newest : this.live ?? newest ?? null;
  }

  /** The look of the dance a frame of hers shows. */
  get danceLook(): Record<string, SettingValue> { return (this.live && this.options.danceLook?.(this.live.id)) ?? {}; }

  private get newest(): SentPlay | undefined { return [...this.sent.values()].at(-1); }

  /** Acts on the play shown; resolves on her `ack` ok. */
  controlAction(control: StageControl): Promise<void> {
    const c = this.listing('actions'), shown = this.shown;
    if (c === null) return Promise.reject(unsupported());
    if (shown === null) return Promise.reject(new ActionFailure('not_playing', i18n.t('appMain:link.notPlaying')));
    return new Promise((resolve, reject) => {
      this.command(c, { v: 1, type: 'control_action', play_id: shown.playId, ...controlFields(control) }, (r) => {
        if (r.ok) {
          // A newer play may have been sent meanwhile.
          const now = this.live?.playId === shown.playId ? this.live : this.sent.get(shown.playId);
          if (now) {
            if (control.op === 'rate') now.rate = control.rate;
            if (control.op === 'shift') now.shift += control.by;
            if (control.op === 'loop') now.part = control.part;
            // While she is paused no progress of hers follows.
            if (this.actionProgress?.playId === now.playId && ['rate', 'shift', 'loop'].includes(control.op)) this.setProgress({ ...this.actionProgress, rate: now.rate, shift: now.shift, part: now.part });
          }
          return resolve();
        }
        reject(r.reason === 'busy' ? new ActionFailure('busy', i18n.t('appMain:link.dragged')) : refusal(r.reason, '', i18n.t('appMain:link.notDone')));
      });
    });
  }

  /** The character's list; asks the avatar only when none arrived since the link came up. */
  async actions(character: string): Promise<Actions> {
    await this.linked();
    if (!this.capabilities.includes('actions')) throw unsupported();
    const latest = this.latestActions.get(character);
    if (latest) return latest;
    if (!this.send({ v: 1, type: 'get_actions' })) throw unsupported();
    return new Promise((resolve, reject) => {
      const end = () => {
        clearTimeout(timer);
        this.listWaiters.delete(w);
      };
      const w = { character, notReady: false, resolve: (a: Actions) => { end(); resolve(a); }, reject: (e: Error) => { end(); reject(e); } };
      const timer = setTimeout(() => w.reject(w.notReady ? new ActionFailure('not_ready', i18n.t('appMain:link.loading')) : timedOut()),
        LINK_TIMING.reply * 1000);
      this.listWaiters.add(w);
    });
  }

  /** Resolves once the avatar reports `started`. The user's play comes first: agentd gives her body up before it, and a `busy`
   *  answer, a sit or walk still ending, is asked again until LINK_TIMING.playBusy is over or a newer play is sent. */
  async playAction(character: string, id: string, speed: number, loop: boolean, from?: PlayFrom): Promise<void> {
    await this.linked();
    let timer: ReturnType<typeof setTimeout> | undefined;
    return new Promise((resolve, reject) => {
      const waiter = {
        sent: () => {
          timer = setTimeout(() => {
            this.giveUp(play!, timedOut());
            this.settlePlay();
          }, LINK_TIMING.playStart * 1000);
        },
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: (e: Error) => { clearTimeout(timer); reject(e); },
      };
      const play = this.sendAction(character, id, speed, loop, waiter, from);
      if (play === null) reject(unsupported());
    });
  }

  /** playAction for the queue, which follows the `action_played` messages itself: sends at once and returns the play id,
   *  null when nothing was sent. Only the answer after the `busy` ones comes as a message. */
  playListed(character: string, id: string, speed: number, loop: boolean, from?: PlayFrom): string | null {
    return this.sendAction(character, id, speed, loop, null, from)?.playId ?? null;
  }

  /** A dance that is not made yet is made first: until then the play is open like a sent one, and what she does goes on. */
  private sendAction(character: string, id: string, speed: number, loop: boolean, waiter: SentPlay['waiter'], from?: PlayFrom): SentPlay | null {
    if (!this.capabilities.includes('actions')) return null;
    const playId = `e-${process.pid}-${Date.now().toString(36)}-${++this.playCounter}`;
    const view = this.options.danceView?.(id) ?? null;
    const line = { v: 1 as const, type: 'play_action' as const, play_id: playId, character, id, speed, ...(loop && { loop }), ...(from && { at_s: from.at, paused: from.paused }), ...(view && { view: viewLine(view) }) };
    const baking = new AbortController();
    const dance = this.options.dance?.(character, id, baking.signal) ?? null;
    if (!(dance instanceof Promise)) return this.sendPlay(playId, id, speed, () => this.send({ ...line, ...(dance !== null && { dance }) }), waiter);
    this.giveUpWaiting();
    const play: SentPlay = { playId, id, rate: speed, shift: 0, part: null, send: () => false, until: 0, retry: null, busy: null, baking, waiter };
    this.sent.set(playId, play);
    this.settlePlay();
    dance.then((folder) => {
      if (this.sent.get(playId) !== play) return;
      play.baking = null;
      play.send = () => this.send({ ...line, dance: folder });
      if (!this.putOnLine(play)) this.refusePlay(play, 'not_sent', disconnected());
    }, (e: unknown) => {
      if (this.sent.get(playId) === play) this.refusePlay(play, 'dance_not_made', e as Error);
    });
    return play;
  }

  /** `play` never got to her: its playAction fails with `failure`, a queue play is answered as rejected. */
  private refusePlay(play: SentPlay, reason: string, failure: Error): void {
    this.sent.delete(play.playId);
    this.settlePlay();
    if (play.waiter !== null) play.waiter.reject(failure);
    else this.emit({ kind: 'message', message: { v: 1, type: 'action_played', play_id: play.playId, id: play.id, phase: 'rejected', reason } });
  }

  /** A user play, after agentd gives her body up; the plays that wait are given up first. Null when not sent. */
  private sendPlay(playId: string, id: string, rate: number, send: SentPlay['send'], waiter: SentPlay['waiter']): SentPlay | null {
    this.giveUpWaiting();
    const play: SentPlay = { playId, id, rate, shift: 0, part: null, send, until: 0, retry: null, busy: null, baking: null, waiter };
    this.sent.set(playId, play);
    if (this.putOnLine(play)) return play;
    this.sent.delete(playId);
    this.settlePlay();
    return null;
  }

  private putOnLine(play: SentPlay): boolean {
    this.tellPlay(true);
    play.until = Date.now() + LINK_TIMING.playBusy * 1000 * (this.options.timeScale ?? 1);
    const sent = play.send();
    if (sent) play.waiter?.sent();
    queueMicrotask(() => this.settlePerforming());
    return sent;
  }

  /** Gives up the plays that wait out `busy` or a bake: a newer one comes. */
  private giveUpWaiting(): void {
    for (const p of [...this.sent.values()]) if (p.busy !== null || p.baking !== null) this.giveUp(p, rejected('busy'));
  }

  /** `play` will not start, its playAction failing with `failure`: one on the line is stopped if it starts, and the held
   *  `busy` answer of a queue play or a chain comes as a message. */
  private giveUp(play: SentPlay, failure: Error): void {
    this.sent.delete(play.playId);
    clearTimeout(play.retry ?? undefined);
    if (play.baking !== null) {
      play.baking.abort();
      return this.refusePlay(play, 'busy', failure);
    }
    if (play.busy === null) this.abandoned.add(play.playId);
    else if (play.waiter === null) this.emit({ kind: 'message', message: play.busy });
    play.waiter?.reject(failure);
  }

  private tellPlay(playing: boolean): void {
    this.told = playing;
    this.options.onUserPlay?.(playing);
  }

  /** After `sent` or `live` changed: a progress of a play no longer shown goes, and agentd hears that no play is shown. */
  private settlePlay(): void {
    const shown = this.shown;
    if (this.actionProgress !== null && this.actionProgress.playId !== shown?.playId) this.setProgress(null);
    if (shown === null && this.told) this.tellPlay(false);
    // A list sends its next dance on the answer that ends this one.
    queueMicrotask(() => this.settlePerforming());
  }

  private after(seconds: number, fn: () => void): ReturnType<typeof setTimeout> {
    return setTimeout(fn, seconds * 1000 * (this.options.timeScale ?? 1));
  }

  /** Whose package `id` is drawn from and in which look: her remembered one, which may be a model she wears. */
  private lookOf(id: string, appearance: string | null): Omit<C2a['set_character'], 'req' | 'v' | 'type' | 'reload'> {
    const shown = appearance !== null && this.options.worn?.by(appearance) === id ? appearance : id, model = shown !== id;
    const look: ReturnType<HostLink['lookOf']> = { id: shown };
    if (appearance !== null && !model) look.appearance = appearance;
    const hidden = model ? null : this.options.remembered?.hiddenLayers(id);
    if (hidden) look.hidden_layers = hidden;
    // Every remembered appearance of the new character, left out when the line of a set_character would not fit.
    const mods = packageSettings(this.options.remembered?.modSettings(id) ?? {}, id, shown, (worn) => this.options.worn?.by(worn) === id);
    if (Object.keys(mods).length > 0) {
      look.mod_settings = mods;
      // `command` adds the req, encodeLine the newline.
      if (Buffer.byteLength(JSON.stringify({ v: 1, type: 'set_character', ...look, reload: true, req: this.conn?.nextReq })) >= MAX_LINE) {
        this.options.log(`set_character id=${id} mod_settings left out: over ${MAX_LINE} bytes`);
        delete look.mod_settings;
      }
    }
    return look;
  }

  /** The renderer builds her off the screen, in the look a switch to her would ask for; null releases the last. Nothing answers. */
  sendPrepareCharacter(id: string | null, appearance: string | null): void {
    this.send({ v: 1, type: 'prepare_character', ...(id !== null && this.lookOf(id, appearance)) });
  }

  /** Asks her to switch, or with `reload` to load the package of the one she shows again, with the character's remembered look, which may be a model she wears; the reply or the LINK_TIMING.character timeout comes as a `character` event. */
  sendSetCharacter(id: string, appearance: string | null, reload = false): boolean {
    const c = this.conn;
    if (c === null) return false;
    const look = this.lookOf(id, appearance), shown = look.id, model = shown !== id;
    const m: Omit<C2a['set_character'], 'req'> = { v: 1, type: 'set_character', ...look, ...(reload && shown === this.shownPackage && { reload }) };
    // Her list is the old package's.
    if (reload || shown !== this.shownPackage) {
      this.latestActions.delete(id);
      this.loading = id;
    }
    return this.command(c, m, (r, answer) => {
      this.loading = null;
      if (this.capabilities.includes('actions')) this.send({ v: 1, type: 'get_actions' });
      if (answer?.type === 'character_changed') return this.showsCharacter(answer, false);
      const failure = answer?.type === 'character_change_failed' ? { reason: answer.reason, ...(answer.detail !== undefined && { detail: answer.detail }) }
        : { reason: r.ok ? '' : r.reason === 'timeout' ? 'switch_timeout' : lost(r.reason) };
      if (model && PACKAGE_CODES.has(failure.reason)) {
        const { reason: code, ...rest } = failure;
        this.options.worn!.lost(id, shown, { code, ...rest }, false);
        if (this.sendSetCharacter(id, null, true)) return;
      }
      this.emit({ kind: 'character', event: { kind: 'failed', id, ...failure } });
    }, LINK_TIMING.character, ['character_changed', 'character_change_failed'], true);
  }

  /** Asks her to wear `id`; null once she does, else why not. The answer comes as an `appearance` event too. */
  sendSetAppearance(id: string): Promise<string | null> {
    return this.look({ v: 1, type: 'set_appearance', id }, ['appearance_changed', 'appearance_change_failed'], (reason) => {
      if (reason !== null) this.emit({ kind: 'appearance', event: { kind: 'failed', id, reason } });
    });
  }

  /** The whole hidden set, as sendSetAppearance, with a `layers` event. */
  sendSetLayers(hidden: string[]): Promise<string | null> {
    return this.look({ v: 1, type: 'set_layers', hidden }, ['layers_changed', 'layers_change_failed'], (reason) => {
      if (reason === null) this.showsLayers(hidden);
      else this.emit({ kind: 'layers', event: { kind: 'failed', hidden, reason } });
    });
  }

  private look(m: Command, reply: OpenRequest['reply'], ended: (reason: string | null) => void): Promise<string | null> {
    const c = this.conn;
    if (c === null) return Promise.resolve('connection_lost');
    return new Promise((resolve) => {
      this.command(c, m, (r, answer) => {
        const reason = !r.ok ? lost(r.reason) : answer !== null && 'reason' in answer && typeof answer.reason === 'string' ? answer.reason : null;
        ended(reason);
        resolve(reason);
      }, LINK_TIMING.appearance, reply, true);
    });
  }

  /** Sends the character's whole table with `changes`, unless it already has them; ends with her answer, at most LINK_TIMING.reply later. */
  async saveSwitches(character: string, changes: Record<string, boolean>): Promise<void> {
    const latest = this.latestActions.get(character);
    // agentd's table also names chains by their first clip, which are no actions of hers.
    const mine = latest ? Object.entries(changes).filter(([id]) => Object.hasOwn(latest.switches, id)) : Object.entries(changes);
    const switches = { ...latest?.switches, ...Object.fromEntries(mine) };
    if (latest && sameTable(latest.switches, switches)) return;
    const c = this.listing('actions');
    if (c === null) throw unsupported();
    if (latest) this.latestActions.set(character, { ...latest, switches });
    return new Promise((resolve, reject) => {
      this.command(c, { v: 1, type: 'set_action_switches', character, switches }, (r, answer) => {
        if (!r.ok) return reject(r.reason === 'timeout' ? timedOut() : r.reason === 'disconnected' ? disconnected() : new ActionFailure('failed', r.reason));
        if (answer?.type === 'action_switches' && answer.error !== undefined) return reject(new ActionFailure('failed', answer.error));
        resolve();
      }, LINK_TIMING.reply, ['action_switches'], true);
    });
  }

  /** One appearance's whole set; resolves with what she draws of it. One of a package she does not show is as given: she gets it when it loads. */
  async setModSettings(character: string, appearance: string, values: ModValues): Promise<ModReceipt> {
    const c = this.conn;
    if (c === null) throw disconnected();
    const model = this.options.worn?.by(appearance) === character;
    if (this.dressed(character) !== (model ? appearance : character)) return { req: null, character, appearance, values, adjusted: [] };
    const look = model ? MODEL_LOOK : appearance;
    const m = await this.request(c, { v: 1, type: 'set_mod_settings', character, appearance: look, values }, 'mod_settings', LINK_TIMING.ack,
      (why) => refusal(why, i18n.t('appMain:link.modBusy'), i18n.t('appMain:link.modRefused')));
    return { ...m, appearance, adjusted: m.adjusted ?? [] };
  }

  /** Each garment pulled off her goes back on, but for one that its switch hides. */
  putOn(): Promise<void> {
    const c = this.conn;
    if (c === null) return Promise.reject(disconnected());
    return new Promise((resolve, reject) => {
      this.command(c, { v: 1, type: 'put_on' }, (r) => (r.ok ? resolve() : reject(refusal(r.reason, i18n.t('appMain:link.modBusy'), i18n.t('appMain:link.modRefused')))));
    });
  }

  /** Stops the play shown, or `playId` when it is a play sent or the one she plays; does nothing otherwise. Plays sent and
   *  not started yet, every one when no `playId` is given, are given up instead; the one she plays then stays shown. */
  stopAction(playId?: string): void {
    const plays = [...this.sent.values()].filter((p) => playId === undefined || p.playId === playId);
    const live = this.live !== null && (playId === undefined ? plays.length === 0 : playId === this.live.playId) ? this.live : null;
    // A play waiting out `busy` is not on the line; one that is needs a stop if it starts.
    if ((live !== null || plays.some((p) => p.busy === null && p.baking === null)) && !this.capabilities.includes('actions')) throw unsupported();
    for (const p of plays) this.giveUp(p, new ActionFailure('stopped', i18n.t('appMain:collaboration.interrupted')));
    this.settlePlay();
    if (live === null || live.stopping) return;
    if (!this.send({ v: 1, type: 'stop_action', play_id: live.playId })) throw unsupported();
    live.stopping = true;
  }

  sendSurfaces(seq: number, windows: SurfaceWindow[]): boolean {
    return this.send({ v: 1, type: 'surfaces', seq, windows });
  }

  sendSurface(s: SurfaceUpdate): boolean {
    return this.send({ v: 1, type: 'surface', ...s });
  }

  /** The covering window, or null when she is no longer covered. */
  sendCovered(w: { window_id: number; generation: number; frame: Box } | null): boolean {
    return this.send({ v: 1, type: 'covered', ...(w ?? { window_id: null }) });
  }

  /** A window comes at her; what her body does then is the renderer's. */
  sendWindowHit(hit: NonNullable<WindowDecision['hit']>): boolean {
    return this.send({ v: 1, type: 'window_hit', ...hit });
  }

  /** Whether the water of 射流无人机 lands on her, and the side it comes from. */
  sendSpray(spray: Omit<C2a['spray'], 'v' | 'type'>): boolean {
    return this.send({ v: 1, type: 'spray', ...spray });
  }

  sendWindowPlay(pose: WindowPose): boolean {
    return this.send({ v: 1, type: 'window_play', ...pose });
  }

  /** All current rects in global points, `[]` to clear; every screen while she takes no clicks. */
  sendPassThrough(rects: Box[]): boolean {
    if (this.conn) this.conn.passThrough = rects;
    return this.send({ v: 1, type: 'pass_through', rects: this.clickThroughAll || this.acting || this.followed ? EVERYWHERE : rects });
  }

  /** `open` as a panel shows beside her, `close` with the same token as it goes. */
  sendPresent(token: string, side: C2a['present']['side'], phase: C2a['present']['phase']): boolean {
    return this.send({ v: 1, type: 'present', token, side, phase });
  }

  sendLivePose(pose: LivePosePayload): boolean {
    return this.send({ v: 1, type: 'live_pose', ...pose });
  }

  /** `soundOutput()` changed; sent again, as at each hello. */
  soundOutputChanged(): void {
    const device = this.options.soundOutput?.();
    if (device !== undefined) this.send({ v: 1, type: 'set_audio_output', device });
  }

  /** `touchSettings()` changed; sent again, as at each hello. */
  touchSettingsChanged(): void {
    const s = this.options.touchSettings;
    if (s) this.send({ v: 1, type: 'touch_settings', ...s() });
  }

  sendSetRender(payload: Record<string, unknown>, onResult?: (r: CommandResult) => void): boolean {
    const c = this.conn;
    if (c === null) return false;
    // The payload's groups come from settings (camera-model.ts), which build them untyped.
    const m = { ...payload, v: 1, type: 'set_render' } as Omit<C2a['set_render'], 'req'>;
    // A live sample still waiting would land after this camera; its timer finds nothing and sends nothing.
    if (m.camera !== undefined) c.cameraLivePending = null;
    return this.command(c, m, onResult);
  }

  /** A sample of a gesture in progress, without `req`; samples within LINK_TIMING.cameraLive of the last one sent merge into
   *  the newest, which goes out then. `zoom` is 全身's; `lens` 半身's camera and box. */
  sendCameraLive(yaw: number, pitch: number, zoom?: number, lens?: { distance: number; fov: number; head?: number; size?: number; rise?: number; cover?: boolean }): boolean {
    const c = this.conn;
    if (c === null) return false;
    const camera = { yaw, pitch, ...(zoom !== undefined && { zoom }), live: true, ...lens };
    const waiting = c.cameraLivePending !== null;
    c.cameraLivePending = { v: 1, type: 'set_render', camera };
    const flush = () => {
      const pending = c.cameraLivePending;
      if (pending === null || this.conn !== c) return;
      c.cameraLivePending = null;
      c.cameraLiveAt = now();
      this.write(c, pending);
    };
    const wait = LINK_TIMING.cameraLive - (now() - c.cameraLiveAt);
    if (!waiting && wait > 0) setTimeout(flush, wait * 1000);
    else if (!waiting) flush();
    return true;
  }

  /** Asks for, or ends, the close-up. */
  sendCloseup(on: boolean): boolean {
    const c = this.conn;
    return c !== null && this.command(c, { v: 1, type: 'set_render', camera: { closeup: on } });
  }

  /** `id` null goes back to automatic. */
  sendSetPose(id: string | null, onResult?: (r: CommandResult) => void): boolean {
    const c = this.listing('poses');
    return c !== null && this.currentCharacter !== null
      && this.command(c, { v: 1, type: 'set_pose', character: this.currentCharacter, id, lock: false }, onResult);
  }

  /** Opens her card table, or closes it; the `ack` of an open carries her seat. */
  sendRoom(r: { open: true; landlord?: boolean } | { close: true },
    onResult?: (r: CommandResult, ack: A2c['ack'] | null) => void): boolean {
    const c = this.conn;
    return c !== null && this.command(c, { v: 1, type: 'room', ...r }, onResult as OpenRequest['done'], LINK_TIMING.room);
  }

  /** The chain edits and blends she plays `character`'s motions by, and her switches. */
  saveMotionEdits(character: string, { switches, links, motion_overrides: { blend_in } }: MotionEdits): void {
    this.send({ v: 1, type: 'set_motion_overrides', character, links, blend_in });
    this.saveSwitches(character, switches).catch((e: unknown) => this.options.log(`switches of ${character} not sent: ${errorText(e)}`));
  }

  /** The chain from `start` once, a user play as playListed's; `action_played` with `chain` follows an ok `ack`. */
  playChain(playId: string, character: string, start: string, onResult?: (r: CommandResult) => void): boolean {
    const c = this.listing('actions');
    if (c === null) return false;
    return this.sendPlay(playId, start, 1, () => this.command(c, { v: 1, type: 'play_chain', play_id: playId, character, start, speed: 1 }, (r) => {
      if (!r.ok && this.sent.delete(playId)) this.settlePlay();
      onResult?.(r);
    }), null) !== null;
  }

  /** Her `captured` file name and pixel size; `scale`: percent of the pixels she has on the screen. Fails with code `unsupported`, `busy`, `failed` or `timeout`. */
  async capture(scale: number): Promise<{ file: string; width: number; height: number }> {
    const c = this.listing('capture');
    if (c === null) throw captureFailure('unsupported');
    const { file, width, height } = await this.request(c, { v: 1, type: 'capture', scale }, 'captured', LINK_TIMING.capture, captureFailure);
    return { file, width, height };
  }

  /** The ids of the looks written. Fails as capture() does. */
  async captureLooks(r: LooksRequest): Promise<string[]> {
    const c = this.conn;
    if (c === null) throw disconnected();
    return (await this.request(c, { v: 1, type: 'capture_looks', ...r }, 'captured_looks', LINK_TIMING.looks, captureFailure)).written;
  }
}
