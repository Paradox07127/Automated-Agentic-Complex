// The Companion's end of C3: on macOS it listens on <support>/run/avatar.sock and the renderer connects;
// on Windows it connects to the named pipe the renderer creates, again every 0.5 s until it is there and after a drop, while
// a renderer process runs (rendererStarted to rendererStopped).
// One connection at a time, the hello handshake, the heartbeat watchdog, inbound messages to listeners, and the requests the
// bridge ops make.
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { i18n } from '../../common/i18n.ts';
import { MAX_SOCKET_PATH, runEndpoint } from '../../common/agentd.ts';
import {
  type Actions, type AvatarHello, type BodyAction, type BodyState, type Box, boxContains, type CompanionBuild,
  type Capsule, capsuleHit, capsulesBox, capsulesOf, COMPANION_CAPABILITIES, companionHello, CURSOR,
  CursorKinematics, decodeLine, type Body, detailOf, encodeLine, type Failure, failureOf, helloFallback, type MotionOverridesReceipt,
  type PointerState, type ReactionTrigger, SPEECH_CANCEL_REASONS, TERMINAL_BEHAVIOR_PHASES,
  fpsTier, LineFramer, MAX_LINE, type Stats, type UserFps, Watchdog,
} from '../../common/c3.ts';
import { type A2c, type A2cMessage, a2cProblem, type C2a, type C2aMessage, isA2c } from '../../common/c3.generated.ts';
import { type AppearanceOption, type LayerOption, type ModReceipt, type ModValues, type SwitchReply } from '../../common/looks.ts';
import { type ErrorInput, LineLimiter } from '../../common/error-record.ts';
import { readPlacement } from '../../common/placement.ts';
import type { SurfaceUpdate, SurfaceWindow } from '../../common/surfaces.ts';
import type { CharacterEvent } from '../../common/switch.ts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';

/** runEndpoint's `<support>/run/avatar.sock`, or its per-user directory in /tmp when that is too long. */
export function hostSocketPath(supportDir: string, uid: number): string {
  return runEndpoint(supportDir, 'avatar', 'mac', uid);
}

/** The pipe the Windows renderer creates for this support dir; passed to it as `--agentic-complex-host-socket`. */
export function hostPipePath(supportDir: string): string {
  return runEndpoint(supportDir, 'avatar', 'windows', 0);
}

/** The pipe of the character page's preview on Windows, which the shell's process `pid` creates; passed to the renderer as
 *  `--agentic-complex-preview-rendezvous`. */
export function previewPipePath(supportDir: string, pid: number): string {
  return runEndpoint(supportDir, `preview-${pid}`, 'windows', 0);
}

export type LinkEvent =
  | { kind: 'hello'; hello: AvatarHello }
  | { kind: 'message'; message: A2cMessage }
  | { kind: 'lost'; reason: string }
  | { kind: 'watchdog'; pid: number; reason: string }
  | { kind: 'character'; event: CharacterEvent }
  | { kind: 'appearance'; event: AppearanceEvent }
  | { kind: 'layers'; event: LayersEvent }
  | { kind: 'modSettings'; receipt: ModReceipt }
  | { kind: 'actionProgress'; progress: ActionProgress | null };

/** Where the play shown stands, `t` of `duration` seconds into the clip playing now. */
export interface ActionProgress { playId: string; id: string; t: number; duration: number; paused: boolean }
export type TransportOp = 'pause' | 'resume' | 'seek';

/** HostLink's AppearanceEvent: the list of a hello or `character_changed`, or the reply to an open `set_appearance`. */
type AppearanceEvent =
  | { kind: 'list'; character: string; current: string | null; options: AppearanceOption[]; atHello: boolean }
  | { kind: 'changed'; id: string }
  | { kind: 'failed'; id: string; reason: string };
/** HostLink's LayersEvent. */
type LayersEvent =
  | { kind: 'list'; character: string; layers: LayerOption[]; hidden: string[]; atHello: boolean }
  | { kind: 'changed'; hidden: string[] }
  | { kind: 'failed'; hidden: string[]; reason: string };

/** What the shell remembers of a character: sent with `set_character`, at hello and on each `actions`. */
export interface Remembered {
  hiddenLayers(character: string): string[] | null;
  modSettings(character: string): Record<string, ModValues>;
  switches(character: string): Record<string, boolean> | null;
}

/** `code` is the bridge error code. */
export class ActionFailure extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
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
const timedOut = () => new ActionFailure('failed', i18n.t('appMain:shared.timeout'));

/** A `set_mod_settings` she refused; `ack` is her ack's error. */
class ModRefusal extends ActionFailure {
  constructor(ack: string) {
    super('failed', ack === 'busy' ? i18n.t('appMain:link.modBusy') : i18n.t('appMain:link.modRefused'));
  }
}

/** Timing in seconds. Retry a busy user play every `playRetry` for up to `playBusy`. `room`: a `room` acks after its fades,
 *  the load and the first frame, a close after her leave chain. */
export const LINK_TIMING = { tick: 0.1, ack: 2, reply: 2, playStart: 35, relink: 20, reconnect: 0.5, floodLines: 2000, character: 20,
  appearance: 10, capture: 10, looks: 60, cameraLive: 1 / 30, playBusy: 10, playRetry: 0.25, room: 15 } as const;
/** A gap between ticks over this, in seconds, is the main process stalled, not the renderer; well above timer jitter under load. */
const TICK_STALL = 1;

/** HostLink's onLeftClick, onDoubleClick and onRightClick: `at` in global points. */
export type ClickEvent = { kind: 'left'; at: { x: number; y: number }; region: string | null } | { kind: 'double' }
  | { kind: 'right'; at: { x: number; y: number } };
/** The right button held on her, `at` in global points. */
export interface RightDragEvent { phase: 'down' | 'move' | 'up'; at: { x: number; y: number } }
/** What the renderer asks of the surface source. */
export type SurfaceTrackEvent = { kind: 'track'; trackId: string; windowId: number; generation: number | null }
  | { kind: 'untrack'; trackId: string } | { kind: 'attach'; trackId: string | null };
/** The items as she sent them, `x` and `y` in global points. */
export interface DropEvent { items: Record<string, string>[]; x: number; y: number; truncated: boolean }
export interface PoseState { character: string; id: string | null; locked: boolean }
export interface CameraGesture { phase: 'began' | 'changed' | 'ended'; dx: number; dy: number; zoom: number }
export interface TouchSettings { regions: boolean; pat: boolean; pinch: boolean; greet: boolean }
/** The `ack` of a command, or `timeout` / `disconnected`. */
export type CommandResult = { ok: true } | { ok: false; reason: string };
/** `play_action` and `play_chain` speeds. */
export type ActionSpeed = C2a['play_action']['speed'];
/** A message that takes a `req`, without it: command() numbers it. */
type Command = { [K in keyof C2a]: 'req' extends keyof C2a[K] ? Omit<C2a[K], 'req'> : never }[keyof C2a];
export interface MotionOverrides { chains: Record<string, boolean>; pools: Record<string, { clip: string; weight: number }[]>;
  blend_in: Record<string, number> }
/** The capabilities this shell lists only when its caller says it sends their messages. */
export type OfferedCapability = 'pass_through' | 'render_live' | 'camera_free' | 'camera_track' | 'capture'
  | 'motion_overrides' | 'play_chain' | 'photo' | 'camera_bust' | 'camera_lens' | 'action_transport' | 'live_pose'
  | 'room_switch' | 'capture_looks';
/** `capture_looks`' request: each look's appearance of `character` in the package at `package` with its `overlay`, written as a
 *  `width`×`height` PNG to its absolute `file`. */
export interface LooksRequest { package: string; overlay: string | null; character: string; width: number; height: number;
  looks: { id: string; file: string }[]; hidden_layers?: string[]; mod_settings?: Record<string, ModValues> }
export interface LivePosePayload {
  active: boolean;
  hips_node?: number;
  hips_pos?: [number, number, number];
  bones?: [number, number, number, number, number][];
  face?: [string, number][];
}
/** Queued output past this closes the connection; `trace` and `behavior_receipt` with `motion_state` and `body_action` lines
 *  a second, and `body_state` lines a second on their own. */
export const LINK_LIMITS = { outputBytes: 256 * 1024, traceRate: 20, receiptRate: 20, traceEvents: 50 } as const;

export interface LinkOptions {
  /** A Unix socket path (`unix`) or a named pipe (`pipe`). */
  path: string;
  transport: 'unix' | 'pipe';
  pid: number;
  build: CompanionBuild;
  /** config.json `render_fps`, `battery_low_fps`, read at each `fps_tier` (the hello, a saved setting, hiding, showing, a pause). */
  fps(): { userFps: UserFps; batteryLow: boolean };
  log(line: string): void;
  /** Her window came to the front: a renderer that is not hidden said hello, or acked a `set_visible` true. */
  onAvatarShown?(): void;
  /** Gets each message the contract rejects (log.ts recordError). */
  recordError?(e: ErrorInput): void;
  remembered?: Remembered;
  /** Scales the reply timeouts; tests shorten them with it. */
  timeScale?: number;
  /** The pointer in C3 global points, read every CURSOR.sample s; with it the link sends `cursor` and lists
   *  `pointer`. */
  cursor?(): { x: number; y: number };
  /** HostLink.buttonsDown: a mouse button is held, read at each `cursor` sample; false when absent. */
  buttonsDown?(): boolean;
  /** `trace_epoch` must be monotonic across restarts. Defaults to wall-clock milliseconds. */
  traceEpoch?(): number;
  /** Each lists its capability: the events of a `trace`, a `behavior_receipt` and a `motion_request`,
   *  without `v` and `type`, for agentd. */
  onTrace?(events: A2c['trace']['events']): void;
  onBehaviorReceipt?(receipt: Body<A2c['behavior_receipt']>): void;
  /** Each `motion_state` without `v` and `type`, when both hellos list `behavior_receipt`. */
  onMotionState?(state: Body<A2c['motion_state']>): void;
  /** Each `body_state` and `body_action` without `v` and `type`, under the same rules as `motion_state`. */
  onBodyState?(state: BodyState): void;
  onBodyAction?(action: BodyAction): void;
  /** Each `unit_state` without `v` and `type`, as `motion_state`, from an avatar whose hello lists `dispatch_unit`. */
  onUnitState?(state: Body<A2c['unit_state']>): void;
  /** True before the user's `play_action`: agentd gives her body up; false once no user play is asked for or plays. */
  onUserPlay?(playing: boolean): void;
  onMotionRequest?(request: Body<A2c['motion_request']>): void;
  /** Each of these receives its messages that carry the fields it reads; the ones that list a capability do so only when given: `presentation`,
   *  `drop`, `poses`, `camera_gesture`, and `surfaces`, `opacity`, `layering` for onSurfaceTrack. */
  onClick?(e: ClickEvent): void;
  onPresentationState?(state: Body<A2c['presentation_state']>): void;
  /** `reason` is agentd's `/speech/cancel` one. */
  onSpeechCancelled?(speechId: string, reason: string): void;
  /** Each `playback` without `v` and `type`; at a drop, `interrupted` `connection_lost` for each speech still open. */
  onPlayback?(body: Body<A2c['playback']>): void;
  onSurfaceTrack?(e: SurfaceTrackEvent): void;
  onDrop?(d: DropEvent): void;
  /** A drag of hers began (each `drag` `begin`). */
  onDragBegin?(): void;
  /** A drag of hers ended at `at`, in global points; `excludedPids` are her renderer's and this shell's. */
  onDragRelease?(at: { x: number; y: number }, excludedPids: readonly number[]): void;
  /** Each `reaction`'s trigger; lists `reactions`. */
  onReaction?(trigger: ReactionTrigger): void;
  onMotionStroke?(token: string, clip: string): void;
  onPoseState?(s: PoseState): void;
  onCameraGesture?(g: CameraGesture): void;
  /** Lists `right_drag`; each one after its `down`. */
  onRightDrag?(e: RightDragEvent): void;
  /** Lists `moving`; each change, and false when the link that said true ends. */
  onMoving?(moving: boolean): void;
  /** Lists `touch`; read at each hello that lists it, and by touchSettingsChanged. */
  touchSettings?(): TouchSettings;
  /** Each `set_action_switches` and `set_motion_overrides` written, with the character it is for. */
  onMotionSettings?(character: string): void;
  /** Fallback character id when `hello.character` is omitted or empty (from the character library / config). */
  defaultCharacter?: () => string | null;
  /** Listed after the others, for a caller that sends their messages. */
  offers?: readonly OfferedCapability[];
}

class Connection {
  readonly socket: Socket;
  readonly framer = new LineFramer();
  hello: AvatarHello | null = null;
  watchdog: Watchdog | null = null;
  watchdogFired = false;
  /** `heartbeat stale` and `rejected type=…` lines, at most one a minute each. */
  readonly lines = new LineLimiter();
  /** The last stale went to the log: its `heartbeat resumed` does too. */
  staleLogged = false;
  readonly lineTimes: number[] = [];
  /** Request IDs are numbered per connection. */
  nextReq = 1;
  /** This renderer's last valid `placement` and `stats`. */
  placement: A2c['placement'] | null = null;
  stats: Stats | null = null;
  frame: Box | null = null;
  windowNumber: number | null = null;
  capsules: Capsule[] = [];
  /** `capsules` are in global points rather than window points. */
  capsulesGlobal = false;
  capsulesAt = -Infinity;
  dragging = false;
  /** The right button is held after `down` and before `up`. `moving` tracks the last renderer report. */
  rightHeld = false;
  moving = false;
  /** Where `cursor.hit` stays false, in global points (setHitExclusions). */
  above: Box[] = [];
  passThrough: Box[] = [];
  /** When the last `camera.live` sample went out, and the newest one waiting for its turn. */
  cameraLiveAt = -Infinity;
  cameraLivePending: C2a['set_render'] | null = null;
  traceEpoch = 0;
  /** Receive times of the last LINK_LIMITS.traceRate `trace` and receiptRate forwarded receipts, `motion_state` and
   *  `body_action`, and receiptRate `body_state`. */
  traceTimes: number[] = [];
  receiptTimes: number[] = [];
  bodyStateTimes: number[] = [];
  /** `turn_generation` of each behavior whose last receipt was not terminal. */
  readonly openBehaviors = new Map<string, number>();
  /** The last `playback` of each speech `started` and not yet ended. */
  readonly openSpeech = new Map<string, { clause_id: string | null; sample: number; rate: number }>();
  lastCursor: { x: number; y: number; inside: boolean; hit: boolean } | null = null;
  lastCursorAt = -Infinity;
  lastPoint: { x: number; y: number } | null = null;
  readonly kinematics = new CursorKinematics();
  /** The inputs of the last `kinematics` sample, since when they have not changed, and the sample times left out since. */
  kinematicsFed: { t: number; since: number; x: number; y: number; box: Box | null; hit: boolean } | null = null;
  kinematicsSkipped: number[] = [];
  pointerSent: PointerState = { speed: 0, hoverMs: 0, near: false, shake: false };
  pointerAt = -Infinity;
  /** Lines not yet handed to the socket; a `cursor`, `pointer` or `surfaces` replaces the queued one of its type. */
  out: { line: string; key: string | null; bytes: number }[] = [];
  outBytes = 0;
  constructor(socket: Socket) {
    this.socket = socket;
  }
  get capabilities(): string[] {
    return this.hello?.capabilities ?? [];
  }
}

const now = () => performance.now() / 1000;
const sameTable = (a: Record<string, boolean>, b: Record<string, boolean>) =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => b[k] === v);
/** `c`'s capsules' bounding box in global points; null without capsules, or for window ones without a `window_frame`. */
function capsulesGlobalBox(c: Connection): Box | null {
  const origin = c.capsulesGlobal ? { x: 0, y: 0 } : c.frame, box = capsulesBox(c.capsules);
  return box && origin && { ...box, x: box.x + origin.x, y: box.y + origin.y };
}

/** The longest window CursorKinematics looks back over. */
const KINEMATICS_MEMORY = Math.max(CursorKinematics.speedWindow, CursorKinematics.shakeWindow, CursorKinematics.nearBoundsWindow);
const sameBox = (a: Box | null, b: Box | null) => a === b || (a !== null && b !== null && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h);

/** `c.kinematics.sample`, left out while its inputs have stayed the same longer than KINEMATICS_MEMORY, where a sample
 *  changes none of its state; the samples left out within that memory are fed in before the next one that differs. */
function sampleKinematics(c: Connection, t: number, p: { x: number; y: number }, box: Box | null, hit: boolean): void {
  const k = c.kinematicsFed, same = k !== null && k.x === p.x && k.y === p.y && k.hit === hit && sameBox(k.box, box);
  if (same && k.t - k.since > KINEMATICS_MEMORY) {
    c.kinematicsSkipped.push(t);
    while (t - c.kinematicsSkipped[0]! > KINEMATICS_MEMORY) c.kinematicsSkipped.shift();
    return;
  }
  if (k !== null) for (const s of c.kinematicsSkipped) c.kinematics.sample(s, k, k.box, k.hit);
  c.kinematicsSkipped = [];
  c.kinematics.sample(t, p, box, hit);
  c.kinematicsFed = { t, since: same ? k.since : t, x: p.x, y: p.y, box, hit };
}

/** A `play_action` the user asked for, through playAction or playListed. */
interface SentPlay {
  message: C2a['play_action'];
  /** A `busy` answer is asked again with the same id until then, while no newer play was sent. */
  until: number;
  /** The wait before it is asked again, and the `busy` answer held back meanwhile. */
  retry: ReturnType<typeof setTimeout> | null;
  busy: A2c['action_played'] | null;
  /** playAction's; null for a setlist play, whose answers come as messages. */
  waiter: { resolve(): void; reject(e: Error): void } | null;
}

export class HostLink {
  private readonly options: LinkOptions;
  private server: Server | null = null;
  private conn: Connection | null = null;
  private candidate: Connection | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  /** `now()` at the last tick; null until the first tick of the running timer or connection. */
  private lastTickAt: number | null = null;
  private cursorTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  /** Between rendererStarted and rendererStopped. */
  private rendererRunning = false;
  /** `now()` at the last rendererStarted, for the watchdog's startup grace; null before one. */
  private rendererStartedAt: number | null = null;
  private listeners = new Set<(e: LinkEvent) => void>();
  private _listening = false;
  private _startFailure: Failure | null = null;
  private readonly acks = new Map<number, { type: string; timer: ReturnType<typeof setTimeout>;
    done?: (r: CommandResult, ack: A2c['ack'] | null) => void }>();
  /** Open until the reply that follows their `ack`. */
  private readonly captures = new Map<number, { acked: boolean; resolve(r: { file: string; width: number; height: number }): void;
    reject(e: Error): void }>();
  private readonly lookCaptures = new Map<number, { acked: boolean; resolve(written: string[]): void; reject(e: Error): void }>();
  private readonly overrideRequests = new Map<number, { acked: boolean; resolve(r: MotionOverridesReceipt): void; reject(e: Error): void }>();
  /** Kept across reconnects. */
  private _hidden = false;
  /** 临时全部点穿; kept across reconnects, off at launch. */
  private _clickThroughAll = false;
  /** HostLink.actingThrough: she acts for the user in collaboration; the pointer, hers or theirs, goes through her. */
  private _actingThrough = false;
  /** HostLink.cursorMovedPending: the next cursor sample goes past the gate of a still pointer once. */
  private cursorMovedPending = false;
  /** Lock or sleep, as setSystemPaused last said; kept across reconnects. */
  private systemPaused = false;
  /** Host is sleeping: watchdog ticks stay suspended and clocks reset on wake. */
  private suspended = false;
  private lastTraceEpoch = 0;
  private character: string | null = null;
  private appearance: string | null = null;
  private pipeline: A2c['pipeline'] | null = null;
  /** The last list without an error per character; dropped with the link. */
  private latestActions = new Map<string, Actions>();
  private listWaiters = new Set<{ character: string; notReady: boolean; resolve(a: Actions): void; reject(e: Error): void }>();
  /** linked() calls waiting for a hello. */
  private readonly helloWaits = new Set<(e: Error) => void>();
  /** Each play sent, by `play_id`, until her first answer to it that is not a `busy` asked again; the newest last. */
  private readonly sent = new Map<string, SentPlay>();
  /** The sent play that reported `started`, until a final `action_played` of it; `stopping` once a `stop_action` went. */
  private live: { playId: string; id: string; stopping: boolean } | null = null;
  /** Plays stopAction gave up before any answer to them: a `started` of one is stopped, until a final answer. */
  private readonly abandoned = new Set<string>();
  /** onUserPlay said true last. */
  private holding = false;
  /** Her last `action_progress` of the play shown. */
  private progress: ActionProgress | null = null;
  private playCounter = 0;
  private appearanceOptions: AppearanceOption[] = [];
  private layerOptions: LayerOption[] = [];
  private hiddenList: string[] = [];
  private characterRequest: { id: string; timer: ReturnType<typeof setTimeout> } | null = null;
  private timedOutCharacter: string | null = null;
  private appearanceRequest: { id: string; timer: ReturnType<typeof setTimeout> } | null = null;
  private layersRequest: { hidden: string[]; timer: ReturnType<typeof setTimeout> } | null = null;
  /** One entry per `set_action_switches` sent, oldest first; null for one sent on a list. */
  private switchQueue: ({ resolve(r: SwitchReply): void; reject(e: Error): void } | null)[] = [];
  private readonly modRequests = new Map<number, { acked: boolean; resolve(r: ModReceipt): void; reject(e: Error): void }>();

  /** companionCapabilities, from the options, which do not change after construction. */
  private readonly companion: { list: string[]; set: Set<string> };

  constructor(options: LinkOptions) {
    this.options = options;
    const list = HostLink.companionList(options);
    this.companion = { list, set: new Set(list) };
  }

  get listening(): boolean { return this._listening; }
  /** Why a unix start did not listen: `pipe_in_use` when another process holds the socket, else `link_start_failed`. */
  get startFailure(): Failure | null { return this._startFailure; }
  get path(): string { return this.options.path; }
  /** An avatar's hello has arrived on the current connection. */
  get connected(): boolean { return this.conn?.hello != null; }
  get hello(): AvatarHello | null { return this.conn?.hello ?? null; }
  get capabilities(): string[] { return this.conn?.capabilities ?? []; }
  get currentCharacter(): string | null { return this.character; }
  get currentAppearance(): string | null { return this.appearance; }
  get hidden(): boolean { return this._hidden; }
  /** She walks, as her last `moving` on the current connection says. */
  get moving(): boolean { return this.conn?.moving ?? false; }
  /** A speech she reported `started` on the current connection has not ended. */
  get speaking(): boolean { return (this.conn?.openSpeech.size ?? 0) > 0; }
  /** HostLink.clickThroughAll: every `cursor` goes out with `hit` false while on, except during a drag. */
  get clickThroughAll(): boolean { return this._clickThroughAll; }
  set clickThroughAll(on: boolean) {
    if (this._clickThroughAll !== on) this.cursorMovedPending = true;
    this._clickThroughAll = on;
  }
  get actingThrough(): boolean { return this._actingThrough; }
  set actingThrough(on: boolean) {
    if (this._actingThrough !== on) this.cursorMovedPending = true;
    this._actingThrough = on;
  }
  get lastStats(): Stats | null { return this.conn?.hello != null ? this.conn.stats : null; }
  get lastPipeline(): A2c['pipeline'] | null { return this.pipeline; }
  get lastPlacement(): A2c['placement'] | null { return this.conn?.hello != null ? this.conn.placement : null; }
  /** Her window's last `window_frame` in global points; null without one. */
  get avatarFrame(): Box | null { return this.conn?.hello != null ? this.conn.frame : null; }
  get avatarWindowNumber(): number | null { return this.conn?.hello != null ? this.conn.windowNumber : null; }
  /** Her hit capsules' bounding box in global points; null without capsules. */
  get avatarBodyBox(): Box | null { return this.conn?.hello != null ? capsulesGlobalBox(this.conn) : null; }
  /** What this link lists in its hello: COMPANION_CAPABILITIES, then each of these only with what it needs, a receiver of
   *  the lines for `trace`, `behavior_receipt` and `motion_requests` and a cursor for `pointer`; then, in this
   *  order, the ones of the other receivers, `touchSettings` and `offers`. */
  get companionCapabilities(): string[] {
    return this.companion.list;
  }
  private static companionList(o: LinkOptions): string[] {
    const offers: readonly string[] = o.offers ?? [];
    const given: Record<string, unknown> = { presentation: o.onPresentationState, drop: o.onDrop, reactions: o.onReaction, touch: o.touchSettings,
      poses: o.onPoseState, camera_gesture: o.onCameraGesture, surfaces: o.onSurfaceTrack, opacity: o.onSurfaceTrack, layering: o.onSurfaceTrack, window_play: o.onSurfaceTrack,
      right_drag: o.onRightDrag, moving: o.onMoving };
    const later = ['presentation', 'drop', 'reactions', 'pass_through', 'render_live', 'touch', 'poses', 'camera_free', 'camera_track',
      'camera_gesture', 'capture', 'motion_overrides', 'play_chain', 'action_transport', 'live_pose', 'photo', 'camera_bust', 'camera_lens',
      'surfaces', 'opacity',
      'layering', 'window_play',
      'right_drag', 'moving', 'room_switch', 'capture_looks'];
    return [...COMPANION_CAPABILITIES, ...(o.onTrace ? ['trace'] : []), ...(o.onBehaviorReceipt ? ['behavior_receipt'] : []),
      ...(o.cursor ? ['pointer'] : []), ...(o.onMotionRequest ? ['motion_requests'] : []),
      ...later.filter((x) => given[x] !== undefined || offers.includes(x))];
  }
  /** Both this link and the handshaken avatar list `capability`. */
  private both(c: Connection, capability: string): boolean {
    return c.capabilities.includes(capability) && this.companion.set.has(capability);
  }
  /** Her appearances and outfit layers as she last reported them; empty when she has none. */
  get appearances(): AppearanceOption[] { return this.appearanceOptions; }
  get layers(): LayerOption[] { return this.layerOptions; }
  get hiddenLayers(): string[] { return this.hiddenList; }
  /** A `set_appearance` or `set_layers` waits for its reply. */
  get appearanceSwitching(): boolean { return this.appearanceRequest !== null; }
  get layersSwitching(): boolean { return this.layersRequest !== null; }
  /** A `set_character` waits for its reply. */
  get characterSwitching(): boolean { return this.characterRequest !== null; }
  /** `hit` of the last C3 `cursor` sent on the current connection; false before one. */
  get lastCursorHit(): boolean { return this.conn?.lastCursor?.hit === true; }
  /** The windows she is drawn behind (setHitExclusions' `above`), in global points; none without a handshaken avatar. */
  get coveredBy(): readonly Box[] { return this.conn?.hello != null ? this.conn.above : []; }

  on(listener: (e: LinkEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Listens (unix) or begins connecting once a renderer runs (pipe); a unix start that fails leaves `startFailure` set. */
  async start(): Promise<void> {
    this.stopped = false;
    if (this.options.transport === 'pipe') {
      this._listening = true;
      this.dial();
      return;
    }
    try {
      await this.listen();
      this._listening = true;
      this._startFailure = null;
    } catch (e) {
      const detail = errorText(e);
      const code = (e as NodeJS.ErrnoException).code === 'EADDRINUSE' ? 'pipe_in_use' : 'link_start_failed';
      this._startFailure = { code, ...(detailOf(detail) !== undefined && { detail }) };
      this.options.log(`host link not listening: ${code}: ${detail}`);
    }
  }

  /** A renderer process was spawned: a pipe link dials its pipe from now on. */
  rendererStarted(): void {
    this.rendererRunning = true;
    this.rendererStartedAt = now();
    if (this.options.transport === 'pipe') this.dial();
  }

  /** The renderer process exited: a pipe link dials no more until the next one starts. */
  rendererStopped(): void {
    this.rendererRunning = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  /** The renderer launched as `character` failed before or after its hello: a `failed` character event, so a switch waiting
   *  for its hello ends at once. */
  rendererFailed(character: string, failure: Failure): void {
    this.emit({ kind: 'character', event: { kind: 'failed', id: character, reason: failure.code,
      ...(failure.detail !== undefined && { detail: failure.detail }) } });
  }

  stop(): void {
    this.stopped = true;
    for (const end of [...this.helloWaits]) end(disconnected());
    if (this.conn) this.close(this.conn, 'stop');
    if (this.candidate) this.close(this.candidate, 'stop');
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.cursorTimer) clearInterval(this.cursorTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.tickTimer = this.cursorTimer = this.reconnectTimer = null;
    if (this.server) {
      this.server.close();
      this.server = null;
      try { unlinkSync(this.options.path); } catch { /* already gone */ }
    }
    this._listening = false;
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
    try { unlinkSync(path); } catch { /* no stale socket */ }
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

  /** Windows: the renderer owns the pipe; tries again every 0.5 s until it connects. */
  private dial(): void {
    if (this.stopped || !this.rendererRunning || this.conn || this.candidate) return;
    const socket = connect(this.options.path);
    socket.once('connect', () => this.accept(socket));
    socket.once('error', () => {
      socket.destroy();
      if (this.candidate?.socket !== socket && this.conn?.socket !== socket) this.redial();
    });
  }

  private redial(): void {
    if (this.stopped || !this.rendererRunning || this.options.transport !== 'pipe' || this.reconnectTimer) return;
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
    socket.on('data', (chunk: Buffer) => this.readable(c, chunk));
    socket.on('drain', () => this.flush(c));
    socket.on('error', (e) => this.close(c, `read: ${e.message}`));
    socket.on('close', () => this.close(c, 'EOF'));
  }

  private readable(c: Connection, chunk: Buffer): void {
    if (this.conn !== c && this.candidate !== c) return;
    let lines: string[];
    try {
      lines = c.framer.append(chunk);
    } catch (e) {
      return this.close(c, errorText(e));
    }
    for (const line of lines) {
      if (this.conn !== c && this.candidate !== c) return;
      const t = now();
      c.lineTimes.push(t);
      if (c.lineTimes.length > LINK_TIMING.floodLines) {
        if (t - c.lineTimes.shift()! < 1) return this.close(c, 'flood');
      }
      const m = decodeLine(line);
      if (m === null) continue;
      if (!isA2c(m)) {
        this.accepted(m, a2cProblem(m));
        continue;
      }
      // A message the handler cannot use is dropped, not the link.
      try {
        this.handle(m, c);
      } catch (e) {
        this.options.log(`rejected type=${String(m.type)} why=${errorText(e)}`);
      }
    }
  }

  private emit(e: LinkEvent): void {
    for (const l of [...this.listeners]) l(e);
  }

  private handle(m: A2cMessage, c: Connection): void {
    if (c.hello === null) {
      // The first message must be the hello.
      if (m.type === 'hello') this.handshake(m, c);
      return;
    }
    switch (m.type) {
      case 'heartbeat': {
        const verdict = c.watchdog?.heartbeat(m, now());
        if (verdict && 'log' in verdict && c.staleLogged) {
          c.staleLogged = false;
          this.options.log('heartbeat resumed');
        }
        break;
      }
      case 'stats': c.stats = m; break;
      case 'pipeline': this.pipeline = m; break;
      case 'window_frame': {
        const { x, y, w, h } = m.frame;
        c.frame = { x, y, w, h };
        const id = m.window_number;
        c.windowNumber = Number.isSafeInteger(id) && id > 0 ? id : null;
        break;
      }
      case 'hit_capsules':
        c.capsules = capsulesOf(m);
        c.capsulesGlobal = m.space === 'global';
        c.capsulesAt = now();
        break;
      case 'drag':
        if (m.phase === 'begin') {
          c.dragging = true;
          this.options.onDragBegin?.();
        }
        if (m.phase === 'end') {
          c.dragging = false;
          if (m.x !== undefined && m.y !== undefined) {
            this.options.onDragRelease?.({ x: m.x, y: m.y }, [...new Set([c.hello.pid, this.options.pid])]);
          }
        }
        break;
      case 'trace': if (!this.handleTrace(m, c)) return; break;
      case 'behavior_receipt': if (!this.handleReceipt(m, c)) return; break;
      case 'motion_state': if (!this.handleReport(m, c, (b) => this.options.onMotionState?.(b))) return; break;
      // agentd checks their fields.
      case 'body_state': if (!this.handleReport(m, c, (b) => this.options.onBodyState?.(b), 'bodyStateTimes')) return; break;
      case 'body_action': if (!this.handleReport(m, c, (b) => this.options.onBodyAction?.(b))) return; break;
      case 'unit_state':
        if (!(c.capabilities.includes('dispatch_unit') ? this.handleReport(m, c, (b) => this.options.onUnitState?.(b))
          : this.accepted(m, 'capability'))) return;
        break;
      case 'motion_request': if (!this.handleMotionRequest(m, c)) return; break;
      case 'placement': {
        const p = readPlacement(m);
        if ('rejected' in p) return this.options.log(`rejected type=placement why=${p.rejected}`);
        c.placement = m;
        break;
      }
      case 'ack': this.handleAck(m); break;
      case 'character_changed': case 'character_change_failed': if (!this.handleCharacterReply(m)) return; break;
      case 'appearance_changed': case 'appearance_change_failed': if (!this.handleAppearanceReply(m)) return; break;
      case 'layers_changed': case 'layers_change_failed': if (!this.handleLayersReply(m)) return; break;
      case 'mod_settings': this.handleModSettings(m, c); return;
      case 'action_switches': this.handleSwitchReply(m); break;
      case 'actions': this.handleActions(m); break;
      case 'action_played': if (!this.handlePlayed(m, c)) return; break;
      case 'action_progress': if (!this.handleProgress(m, c)) return; break;
      case 'click': if (!this.handleClick(m, c)) return; break;
      case 'presentation_state': if (!this.handlePresentationState(m, c)) return; break;
      case 'speech_cancelled': if (!this.handleSpeechCancelled(m)) return; break;
      case 'playback': if (!this.handlePlayback(m, c)) return; break;
      case 'motion_overrides': if (!this.handleMotionOverrides(m, c)) return; break;
      case 'track_surface': case 'untrack_surface': case 'attach': if (!this.handleSurfaceTrack(m, c)) return; break;
      case 'drop': if (!this.handleDrop(m, c)) return; break;
      case 'reaction': if (!this.handleReaction(m)) return; break;
      case 'motion.stroke': if (!this.handleMotionStroke(m)) return; break;
      case 'pose_state': if (!this.handlePoseState(m, c)) return; break;
      case 'captured': if (!this.handleCaptured(m, c)) return; break;
      case 'captured_looks': if (!this.handleCapturedLooks(m, c)) return; break;
      case 'camera_gesture': if (!this.handleCameraGesture(m, c)) return; break;
      case 'right_drag': if (!this.handleRightDrag(m, c)) return; break;
      case 'moving': if (!this.handleMoving(m, c)) return; break;
    }
    this.emit({ kind: 'message', message: m });
  }

  /** Logs `rejected type=… why=…` for a problem, once a minute per type and why on a connection; true when there is none. */
  private accepted(m: { type: string }, why: string | null): boolean {
    if (why === null) return true;
    const text = `type=${m.type} why=${why}`;
    const line = this.conn ? this.conn.lines.pass(`rejected ${text}`, `rejected ${text}`, Date.now()) : `rejected ${text}`;
    if (line !== null) this.options.log(line);
    this.options.recordError?.({ component: 'renderer-link', code: 'host_message_rejected', message: text });
    return false;
  }

  /** A single click or the right button needs her window's frame. */
  private handleClick(m: A2c['click'], c: Connection): boolean {
    if (!this.options.onClick) return true;
    if (m.region !== undefined && !this.both(c, 'touch')) return this.accepted(m, 'region_capability');
    if (m.button === 'left' && m.count === 2) {
      this.options.onClick({ kind: 'double' });
      return true;
    }
    if (!c.frame) return this.accepted(m, 'window_frame');
    const at = { x: c.frame.x + m.x, y: c.frame.y + m.y };
    this.options.onClick(m.button === 'right' ? { kind: 'right', at } : { kind: 'left', at, region: m.region ?? null });
    return true;
  }

  /** `presentation_state`: a state of the character she shows. */
  private handlePresentationState(m: A2c['presentation_state'], c: Connection): boolean {
    if (!this.options.onPresentationState) return true;
    const why = !this.both(c, 'presentation') ? 'capability' : m.character !== this.character ? 'character' : null;
    if (!this.accepted(m, why)) return false;
    const { v: _v, type: _type, ...body } = m;
    this.options.onPresentationState!(body);
    return true;
  }

  private handleSpeechCancelled(m: A2c['speech_cancelled']): boolean {
    this.options.onSpeechCancelled?.(m.speech_id, SPEECH_CANCEL_REASONS[m.reason]);
    return true;
  }

  /** Forwarded without `v` and `type`; the speeches it opens are kept for a drop. */
  private handlePlayback(m: A2c['playback'], c: Connection): boolean {
    if (!this.options.onPlayback) return true;
    const id = m.speech_id, last = { clause_id: m.clause_id, sample: m.sample, rate: m.rate };
    if (m.state === 'ended' || m.state === 'interrupted' || m.state === 'failed') c.openSpeech.delete(id);
    else if (m.state === 'started' || c.openSpeech.has(id)) c.openSpeech.set(id, last);
    const { v: _v, type: _type, ...body } = m;
    this.options.onPlayback(body);
    return true;
  }

  /** Ends the open `set_motion_overrides` of the same `req` once its `ack` came. */
  private handleMotionOverrides(m: A2c['motion_overrides'], c: Connection): boolean {
    if (!this.accepted(m, c.capabilities.includes('motion_overrides') ? null : 'capability')) return false;
    const receipt: MotionOverridesReceipt = { req: m.req, character: m.character, applied: m.applied, adjusted: m.adjusted,
      truncated: m.truncated === true };
    const open = this.overrideRequests.get(receipt.req);
    if (!open?.acked) {
      this.options.log(`motion_overrides req=${receipt.req} ignored: no acked request for it`);
      return false;
    }
    this.overrideRequests.delete(receipt.req);
    const a = receipt.applied;
    this.options.log(`motion_overrides req=${receipt.req} character=${receipt.character} applied=${a.chains},${a.pools},${a.blend_in} `
      + `adjusted=${receipt.adjusted.length}`);
    open.resolve(receipt);
    return true;
  }

  /** For the surface source when this link has one and she lists `surfaces` (`layering` for `attach`). */
  private handleSurfaceTrack(m: A2c['track_surface' | 'untrack_surface' | 'attach'], c: Connection): boolean {
    if (!this.options.onSurfaceTrack) return true;
    const listed = this.both(c, 'surfaces') && (m.type !== 'attach' || this.both(c, 'layering'));
    if (!this.accepted(m, listed ? null : 'capability')) return false;
    this.options.log(`${m.type} track_id=${String(m.track_id)}`);
    // The rects above the attached window change with it.
    if (m.type === 'attach') this.cursorMovedPending = true;
    this.options.onSurfaceTrack!(m.type === 'attach' ? { kind: 'attach', trackId: m.track_id }
      : m.type === 'untrack_surface' ? { kind: 'untrack', trackId: m.track_id }
        : { kind: 'track', trackId: m.track_id, windowId: m.window_id, generation: m.generation ?? null });
    return true;
  }

  /** Both sides list `drop`. */
  private handleDrop(m: A2c['drop'], c: Connection): boolean {
    if (!this.options.onDrop) return true;
    if (!this.accepted(m, this.both(c, 'drop') ? null : 'capability')) return false;
    this.options.onDrop!({ items: m.items, x: m.x, y: m.y, truncated: m.truncated === true });
    return true;
  }

  /** Only this link lists `reactions`. */
  private handleReaction(m: A2c['reaction']): boolean {
    if (!this.accepted(m, this.companionCapabilities.includes('reactions') ? null : 'capability')) return false;
    this.options.onReaction!(m.trigger);
    return true;
  }

  private handleMotionStroke(m: A2c['motion.stroke']): boolean {
    this.options.onMotionStroke?.(m.token, m.clip);
    return true;
  }

  private handlePoseState(m: A2c['pose_state'], c: Connection): boolean {
    if (!this.options.onPoseState) return true;
    if (!this.accepted(m, this.both(c, 'poses') ? null : 'capability')) return false;
    this.options.log(`pose_state character=${m.character} id=${String(m.id)} locked=${String(m.locked)}`);
    this.options.onPoseState!({ character: m.character, id: m.id, locked: m.locked });
    return true;
  }

  /** Ends the open `capture` of the same `req` once its `ack` came. */
  private handleCaptured(m: A2c['captured'], c: Connection): boolean {
    if (!this.accepted(m, c.capabilities.includes('capture') ? null : 'capability')) return false;
    const { req, file } = m, open = this.captures.get(req);
    if (!open?.acked) {
      this.options.log(`captured req=${req} file=${file} ignored: no acked capture for it`);
      return false;
    }
    this.captures.delete(req);
    this.options.log(`captured req=${req} file=${file} width=${m.width} height=${m.height}`);
    open.resolve({ file, width: m.width, height: m.height });
    return true;
  }

  /** Ends the open `capture_looks` of the same `req` once its `ack` came. */
  private handleCapturedLooks(m: A2c['captured_looks'], c: Connection): boolean {
    if (!this.accepted(m, this.both(c, 'capture_looks') ? null : 'capability')) return false;
    const req = m.req, open = this.lookCaptures.get(req);
    if (!open?.acked) {
      this.options.log(`captured_looks req=${req} ignored: no acked capture_looks for it`);
      return false;
    }
    this.lookCaptures.delete(req);
    this.options.log(`captured_looks req=${req} character=${m.character} written=${m.written.length}`);
    open.resolve(m.written);
    return true;
  }

  /** `changed` comes per pointer event, so only `began` and `ended` are logged. */
  private handleCameraGesture(m: A2c['camera_gesture'], c: Connection): boolean {
    if (!this.options.onCameraGesture) return true;
    if (!this.accepted(m, this.both(c, 'camera_gesture') ? null : 'capability')) return false;
    if (m.phase !== 'changed') this.options.log(`camera_gesture phase=${m.phase}`);
    this.options.onCameraGesture!({ phase: m.phase, dx: m.dx, dy: m.dy, zoom: m.zoom });
    return true;
  }

  /** A move or up only after its down; the held press keeps the hit. */
  private handleRightDrag(m: A2c['right_drag'], c: Connection): boolean {
    if (!this.options.onRightDrag) return true;
    if (!this.accepted(m, this.both(c, 'right_drag') ? null : 'capability')) return false;
    if (m.phase !== 'down' && !c.rightHeld) return this.accepted(m, 'no_down');
    if (m.phase !== 'move') this.options.log(`right_drag phase=${m.phase}`);
    c.rightHeld = m.phase !== 'up';
    this.cursorMovedPending = true;
    this.options.onRightDrag({ phase: m.phase, at: { x: m.x, y: m.y } });
    return true;
  }

  private handleMoving(m: A2c['moving'], c: Connection): boolean {
    if (!this.options.onMoving) return true;
    if (!this.accepted(m, this.both(c, 'moving') ? null : 'capability')) return false;
    c.moving = m.moving;
    this.options.log(`moving ${c.moving}`);
    this.options.onMoving(c.moving);
    return true;
  }

  private handshake(hello: AvatarHello, c: Connection): void {
    if (this.candidate === c) {
      // The connected renderer keeps the link until its connection closes.
      if (this.conn) return this.close(c, 'refused: a renderer is connected');
      this.candidate = null;
      this.conn = c;
    }
    c.hello = hello;
    c.watchdog = new Watchdog(now(), this.rendererStartedAt);
    this.lastTickAt = null;
    const fallback = this.options.defaultCharacter?.() ?? null;
    this.character = hello.character || fallback || null;
    const character = this.character;
    const capabilities = this.companionCapabilities;
    if (capabilities.includes('trace')) {
      c.traceEpoch = this.options.traceEpoch?.() ?? Math.max(this.lastTraceEpoch + 1, Date.now());
      this.lastTraceEpoch = c.traceEpoch;
    }
    this.write(c, companionHello(this.options.pid, this.options.build, capabilities, c.traceEpoch));
    if (this._hidden) this.command(c, { v: 1, type: 'set_visible', visible: false });
    else this.options.onAvatarShown?.();
    this.syncLinkTimers();
    this.sendFpsTier(c);
    // The touch switches after the tier.
    this.sendTouchSettings(c);
    this.options.log(`hello character=${character ?? ''} capabilities=${c.capabilities.join(',')}`);
    const fellBack = helloFallback(hello);
    if (fellBack !== null) {
      this.options.log(`hello fallback requested=${fellBack.requested} code=${fellBack.code}${fellBack.detail !== undefined ? ` detail=${fellBack.detail}` : ''}`);
    }
    this.emit({ kind: 'hello', hello });
    if (character !== null) {
      this.emit({ kind: 'character', event: { kind: 'current', id: character, ...(fellBack !== null && { fallback: fellBack }) } });
      this.reportLooks(hello, character, true);
    }
    // One `set_mod_settings` per remembered appearance she lists. A refusal keeps the stored set: her table may lack the
    // appearance only this launch.
    if (character === null || !c.capabilities.includes('mod_settings')) return;
    const listed = this.appearanceOptions.map((a) => a.id);
    const stored = this.options.remembered?.modSettings(character) ?? {};
    for (const appearance of Object.keys(stored).sort()) {
      if (listed.length > 0 && !listed.includes(appearance)) continue;
      this.sendModSettings(c, character, appearance, stored[appearance]!).then((receipt) => this.emit({ kind: 'modSettings', receipt }),
        (e: Error) => this.options.log(`set_mod_settings appearance=${appearance} at hello failed: ${e.message}`));
    }
  }

  /** At most LINK_LIMITS.traceRate lines a second of 1–traceEvents events, which go to onTrace. */
  private handleTrace(m: A2c['trace'], c: Connection): boolean {
    const t = now();
    if (c.traceTimes.length >= LINK_LIMITS.traceRate && t - c.traceTimes[0]! < 1) {
      this.options.log('rejected type=trace why=rate');
      return false;
    }
    c.traceTimes = [...c.traceTimes, t].slice(-LINK_LIMITS.traceRate);
    if (m.events.length < 1 || m.events.length > LINK_LIMITS.traceEvents) {
      this.options.log('rejected type=trace why=events');
      return false;
    }
    this.options.onTrace?.(m.events);
    return true;
  }

  /** A terminal receipt always goes on; others at most LINK_LIMITS.receiptRate a second. */
  private handleReceipt(m: A2c['behavior_receipt'], c: Connection): boolean {
    const id = m.behavior_id, terminal = TERMINAL_BEHAVIOR_PHASES.includes(m.phase);
    if (terminal) c.openBehaviors.delete(id);
    else c.openBehaviors.set(id, m.turn_generation);
    const t = now();
    if (!terminal && c.receiptTimes.length >= LINK_LIMITS.receiptRate && t - c.receiptTimes[0]! < 1) {
      this.options.log('rejected type=behavior_receipt why=rate');
      return false;
    }
    c.receiptTimes = [...c.receiptTimes, t].slice(-LINK_LIMITS.receiptRate);
    const { v: _v, type: _type, ...body } = m;
    this.options.onBehaviorReceipt?.(body);
    return true;
  }

  /** `motion_state` and `body_action` share the receipt rate limit; `body_state`, sent only on a change and never again,
   *  has its own so a burst of the others cannot drop it. Excess reports are dropped. */
  private handleReport<M extends A2cMessage>(m: M, c: Connection, deliver: (body: Body<M>) => void,
    budget: 'receiptTimes' | 'bodyStateTimes' = 'receiptTimes'): boolean {
    if (!this.accepted(m, this.both(c, 'behavior_receipt') ? null : 'capability')) return false;
    const t = now(), times = c[budget];
    if (times.length >= LINK_LIMITS.receiptRate && t - times[0]! < 1) return this.accepted(m, 'rate');
    c[budget] = [...times, t].slice(-LINK_LIMITS.receiptRate);
    const { v: _v, type: _type, ...body } = m;
    deliver(body);
    return true;
  }

  /** Forwarded when this link listed `motion_requests`; no reply line. */
  private handleMotionRequest(m: A2c['motion_request'], c: Connection): boolean {
    const listed = this.options.onMotionRequest && c.capabilities.includes('motion_requests');
    if (!listed) {
      this.options.log('rejected type=motion_request why=capability');
      return false;
    }
    const { v: _v, type: _type, ...body } = m;
    this.options.onMotionRequest!(body);
    return true;
  }

  /** reportAppearances: her appearance and layer lists, as a hello or `character_changed` reports them. */
  private reportLooks(m: A2c['hello' | 'character_changed'], character: string, atHello: boolean): void {
    const current = m.appearance ?? null, options: AppearanceOption[] = m.appearances ?? [];
    this.appearance = current;
    this.appearanceOptions = options;
    this.emit({ kind: 'appearance', event: { kind: 'list', character, current, options, atHello } });
    const layers: LayerOption[] = m.layers ?? [], hidden = m.hidden_layers ?? [];
    this.layerOptions = layers;
    this.hiddenList = hidden;
    this.emit({ kind: 'layers', event: { kind: 'list', character, layers, hidden, atHello } });
  }

  /** The reply to the open `set_character`, or a `character_changed` after its timeout; false when it is dropped. */
  private handleCharacterReply(m: A2c['character_changed' | 'character_change_failed']): boolean {
    const id = m.id, reason = m.type === 'character_change_failed' ? m.reason : '';
    const request = this.characterRequest;
    if (request === null || request.id !== id) {
      if (id !== '' && id === this.timedOutCharacter) {
        this.timedOutCharacter = null;
        this.options.log(`${m.type} id=${id} reason=${reason} came after the timeout`);
        if (m.type === 'character_changed') {
          this.character = id;
          this.emit({ kind: 'character', event: { kind: 'lateChanged', id } });
          this.reportLooks(m, id, false);
          return true;
        }
        return false;
      }
      this.options.log(`${m.type} id=${id} reason=${reason} ignored: no open request for it`);
      return false;
    }
    clearTimeout(request.timer);
    this.characterRequest = null;
    this.timedOutCharacter = null;
    this.options.log(`${m.type} id=${id} ms=${m.type === 'character_changed' ? m.ms : ''} reason=${reason}`);
    if (m.type === 'character_changed') {
      this.character = id;
      this.emit({ kind: 'character', event: { kind: 'changed', id } });
      this.reportLooks(m, id, false);
    } else {
      const detail = failureOf(m)?.detail;
      if (detail !== undefined) this.options.log(`character_change_failed id=${id} detail=${detail}`);
      this.emit({ kind: 'character', event: { kind: 'failed', id, reason, ...(detail !== undefined && { detail }) } });
    }
    return true;
  }

  /** The reply to the open `set_appearance`; false when it is dropped. */
  private handleAppearanceReply(m: A2c['appearance_changed' | 'appearance_change_failed']): boolean {
    const id = m.id, reason = m.type === 'appearance_change_failed' ? m.reason : '';
    const request = this.appearanceRequest;
    if (request === null || request.id !== id) {
      this.options.log(`${m.type} id=${id} reason=${reason} ignored: no open request for it`);
      return false;
    }
    clearTimeout(request.timer);
    this.appearanceRequest = null;
    this.options.log(`${m.type} id=${id} reason=${reason}`);
    if (m.type === 'appearance_changed') {
      this.appearance = id;
      this.emit({ kind: 'appearance', event: { kind: 'changed', id } });
    } else {
      this.emit({ kind: 'appearance', event: { kind: 'failed', id, reason } });
    }
    return true;
  }

  /** A reply is reported whether or not a `set_layers` is open, and ends the open one. */
  private handleLayersReply(m: A2c['layers_changed' | 'layers_change_failed']): boolean {
    const hidden = m.hidden;
    if (this.layersRequest) clearTimeout(this.layersRequest.timer);
    this.layersRequest = null;
    this.options.log(`${m.type} hidden=${hidden.join(',')}${m.type === 'layers_change_failed' ? ` reason=${m.reason}` : ''}`);
    if (m.type === 'layers_changed') this.hiddenList = hidden;
    this.emit({ kind: 'layers', event: m.type === 'layers_change_failed' ? { kind: 'failed', hidden, reason: m.reason } : { kind: 'changed', hidden } });
    return true;
  }

  /** Ends the open `set_mod_settings` of the same `req` once its `ack` came; `req` null is her own report. */
  private handleModSettings(m: A2c['mod_settings'], c: Connection): void {
    if (!c.capabilities.includes('mod_settings')) return this.options.log('rejected type=mod_settings why=capability');
    const receipt: ModReceipt = { req: m.req, character: m.character, appearance: m.appearance, values: m.values, adjusted: m.adjusted ?? [] };
    const summary = `character=${receipt.character} appearance=${receipt.appearance} values=${Object.keys(receipt.values).length} `
      + `adjusted=${receipt.adjusted.length}`;
    if (receipt.req === null) return this.options.log(`mod_settings req=null ${summary}`);
    const open = this.modRequests.get(receipt.req);
    if (!open?.acked) return this.options.log(`mod_settings req=${receipt.req} ignored: no acked request for it`);
    this.modRequests.delete(receipt.req);
    this.options.log(`mod_settings req=${receipt.req} ${summary}`);
    open.resolve(receipt);
  }

  /** One `action_switches` per `set_action_switches`, in order. */
  private handleSwitchReply(m: A2c['action_switches']): void {
    const reply: SwitchReply = { character: m.character, switches: m.switches, adjusted: m.adjusted,
      ...(m.error !== undefined && { error: m.error }) };
    if (this.switchQueue.length === 0) return this.options.log('action_switches without a request');
    const waiter = this.switchQueue.shift()!;
    const latest = this.latestActions.get(reply.character);
    if (reply.error === undefined && latest) this.latestActions.set(reply.character, { ...latest, switches: reply.switches });
    waiter?.resolve(reply);
  }

  private close(c: Connection, reason: string): void {
    const wasActive = this.conn === c;
    if (this.candidate === c) this.candidate = null;
    else if (wasActive) this.conn = null;
    else return;
    c.socket.destroy();
    c.out = [];
    c.outBytes = 0;
    this.options.log(`avatar disconnected: ${reason}`);
    // Behaviors not yet terminal end as connection_lost.
    const atMs = Date.now();
    for (const [id, generation] of [...c.openBehaviors].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      this.options.onBehaviorReceipt?.({ behavior_id: id, phase: 'cancelled', reason: 'connection_lost', at_ms: atMs, turn_generation: generation });
    }
    c.openBehaviors.clear();
    // Speeches still playing end as connection_lost.
    for (const [id, open] of [...c.openSpeech].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      this.options.onPlayback?.({ speech_id: id, clause_id: open.clause_id, state: 'interrupted', reason: 'connection_lost', sample: open.sample,
        rate: open.rate });
    }
    c.openSpeech.clear();
    // The link's end is moving false.
    if (wasActive && c.moving) {
      c.moving = false;
      this.options.onMoving?.(false);
    }
    if (wasActive) {
      this.latestActions.clear();
      const plays = [...this.sent.values()];
      this.sent.clear();
      this.live = null;
      this.abandoned.clear();
      this.settlePlay();
      for (const p of plays) {
        if (p.retry !== null) clearTimeout(p.retry);
        p.waiter?.reject(disconnected());
      }
      for (const w of this.listWaiters) w.reject(disconnected());
      this.listWaiters.clear();
      const acks = [...this.acks.values()];
      this.acks.clear();
      for (const a of acks) clearTimeout(a.timer);
      // stop() closes on quit, where a failure would make the caller restart her.
      if (reason !== 'stop') for (const a of acks) a.done?.({ ok: false, reason: 'disconnected' }, null);
      for (const w of this.captures.values()) w.reject(new ActionFailure('failed', 'disconnected'));
      this.captures.clear();
      for (const w of this.lookCaptures.values()) w.reject(new ActionFailure('failed', 'disconnected'));
      this.lookCaptures.clear();
      for (const w of this.overrideRequests.values()) w.reject(disconnected());
      this.overrideRequests.clear();
      for (const w of this.switchQueue.splice(0)) w?.reject(disconnected());
      for (const w of this.modRequests.values()) w.reject(disconnected());
      this.modRequests.clear();
      this.appearanceOptions = this.layerOptions = [];
      this.hiddenList = [];
      const character = this.characterRequest, appearance = this.appearanceRequest, layers = this.layersRequest;
      for (const r of [character, appearance, layers]) if (r) clearTimeout(r.timer);
      this.characterRequest = this.appearanceRequest = this.layersRequest = null;
      this.timedOutCharacter = null;
      if (character) this.emit({ kind: 'character', event: { kind: 'failed', id: character.id, reason: 'connection_lost' } });
      if (appearance) this.emit({ kind: 'appearance', event: { kind: 'failed', id: appearance.id, reason: 'connection_lost' } });
      if (layers) this.emit({ kind: 'layers', event: { kind: 'failed', hidden: layers.hidden, reason: 'connection_lost' } });
      this.syncLinkTimers();
      this.emit({ kind: 'lost', reason });
    }
    this.redial();
  }

  private tick(): void {
    const at = now(), gap = this.lastTickAt === null ? 0 : at - this.lastTickAt;
    this.lastTickAt = at;
    const c = this.conn;
    if (this.suspended || !c?.watchdog || c.watchdogFired) return;
    if (gap > TICK_STALL) {
      c.watchdog.reset(at);
      c.staleLogged = false;
      this.options.log(`watchdog clock reset after a main-loop stall of ${gap.toFixed(1)} s`);
      return;
    }
    const verdict = c.watchdog.check(now(), this._hidden);
    if (verdict === null) return;
    if ('log' in verdict) {
      const line = c.lines.pass('stale', 'heartbeat stale 300 ms', Date.now());
      if (line !== null) this.options.log(line);
      c.staleLogged = line !== null;
      return;
    }
    c.watchdogFired = true;
    this.options.log(`watchdog kill pid=${c.hello?.pid} reason=${verdict.kill}`);
    this.emit({ kind: 'watchdog', pid: Number(c.hello?.pid), reason: verdict.kill });
  }

  /** Lines wait while the socket is backed up; a newer `cursor`, `pointer`, `surfaces` or
   *  `surface` of one track replaces the waiting one, and over LINK_LIMITS.outputBytes waiting closes the connection. */
  private write(c: Connection, m: C2aMessage): boolean {
    let line: string;
    try {
      line = encodeLine(m);
    } catch (e) {
      this.options.log(errorText(e));
      return false;
    }
    const key = ['cursor', 'pointer', 'surfaces', 'window_play'].includes(m.type) ? m.type
      : m.type === 'surface' ? `surface:${m.track_id}` : null;
    if (key !== null) {
      for (const queued of c.out.filter((q) => q.key === key)) c.outBytes -= queued.bytes;
      c.out = c.out.filter((q) => q.key !== key);
    }
    const bytes = Buffer.byteLength(line);
    if (c.outBytes + c.socket.writableLength + bytes > LINK_LIMITS.outputBytes) {
      this.close(c, 'outgoing buffer full');
      return false;
    }
    c.out.push({ line, key, bytes });
    c.outBytes += bytes;
    this.flush(c);
    if (m.type === 'set_action_switches' || m.type === 'set_motion_overrides') {
      this.options.onMotionSettings?.(m.character);
    }
    return true;
  }

  private flush(c: Connection): void {
    while (c.out.length > 0 && !c.socket.writableNeedDrain && !c.socket.destroyed) {
      const next = c.out.shift()!;
      c.outBytes -= next.bytes;
      c.socket.write(next.line);
    }
  }

  /** A missing ack after `wait` s is logged and `done` gets `timeout`. `done` gets the `ack` and its message, or
   *  `disconnected` when the link drops. */
  private command(c: Connection, m: Command, done?: (r: CommandResult, ack: A2c['ack'] | null) => void, wait: number = LINK_TIMING.ack): boolean {
    const req = c.nextReq++;
    const timer = this.after(wait, () => {
      this.acks.delete(req);
      this.options.log(`ack timeout type=${m.type} req=${req}`);
      done?.({ ok: false, reason: 'timeout' }, null);
    });
    this.acks.set(req, { type: m.type, timer, done });
    return this.write(c, { ...m, req });
  }

  private handleAck(m: A2c['ack']): void {
    const req = m.req, error = m.error ?? '';
    const overrides = this.overrideRequests.get(req);
    if (overrides && !overrides.acked) {
      if (m.ok) {
        overrides.acked = true;
        return this.options.log(`ack req=${req} set_motion_overrides ok`);
      }
      this.overrideRequests.delete(req);
      this.options.log(`ack failed type=set_motion_overrides req=${req} error=${error}`);
      return overrides.reject(new ActionFailure('failed', error === 'busy' ? i18n.t('appMain:link.overridesBusy') : i18n.t('appMain:link.overridesRefused')));
    }
    const capture = this.captures.get(req);
    if (capture && !capture.acked) {
      if (m.ok) {
        capture.acked = true;
        return this.options.log(`ack req=${req} capture ok`);
      }
      this.captures.delete(req);
      this.options.log(`ack failed type=capture req=${req} error=${error}`);
      return capture.reject(new ActionFailure(error === 'busy' || error === 'unsupported' ? error : 'failed', error));
    }
    const looks = this.lookCaptures.get(req);
    if (looks && !looks.acked) {
      if (m.ok) {
        looks.acked = true;
        return this.options.log(`ack req=${req} capture_looks ok`);
      }
      this.lookCaptures.delete(req);
      this.options.log(`ack failed type=capture_looks req=${req} error=${error}`);
      return looks.reject(new ActionFailure(error === 'busy' || error === 'unsupported' ? error : 'failed', error));
    }
    const mod = this.modRequests.get(req);
    if (mod && !mod.acked) {
      if (m.ok) {
        mod.acked = true;
        return this.options.log(`ack req=${req} set_mod_settings ok`);
      }
      this.modRequests.delete(req);
      this.options.log(`ack failed type=set_mod_settings req=${req} error=${error}`);
      return mod.reject(new ModRefusal(error));
    }
    const pending = this.acks.get(req);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.acks.delete(req);
    if (!m.ok) this.options.log(`ack type=${pending.type} req=${req} error=${String(m.error)}`);
    pending.done?.(m.ok ? { ok: true } : { ok: false, reason: error }, m);
  }

  /** The tier, `paused` while hidden or paused. */
  private sendFpsTier(c: Connection): void {
    const { userFps, batteryLow } = this.options.fps();
    this.command(c, fpsTier({ paused: this.systemPaused || this._hidden, userFps, batteryLow }));
  }

  /** HostLink.updateFpsSettings: `fps()` changed (a saved setting); the tier and caps go out again. False without an avatar. */
  fpsSettingsChanged(): boolean {
    const c = this.conn;
    if (c?.hello == null) return false;
    this.sendFpsTier(c);
    return true;
  }

  /** HostLink.setSystemPaused: lock or sleep sends the `paused` tier, and the tier again after it unless hidden; kept for
   *  the next connection. False without an avatar. */
  setSystemPaused(paused: boolean): boolean {
    this.systemPaused = paused;
    this.syncLinkTimers();
    const c = this.conn;
    if (c?.hello == null) return false;
    this.sendFpsTier(c);
    return true;
  }

  /** Suspends heartbeat watchdog checks while the host sleeps; on wake, resets the active watchdog's clocks. */
  setSuspended(suspended: boolean): void {
    this.suspended = suspended;
    if (!suspended && this.conn?.watchdog) {
      this.conn.watchdog.reset(now());
      this.conn.staleLogged = false;
    }
    this.syncLinkTimers();
  }

  /** `rect` in window points, null without a target window; false without an avatar. */
  sendPointAt(nudgeId: string, rect: Box | null): boolean {
    return this.send({ v: 1, type: 'point_at', nudge_id: nudgeId, kind: 'alert', rect });
  }

  private syncLinkTimers(): void {
    const connected = !this.stopped && this.conn?.hello != null;
    const watching = connected && !this.suspended;
    if (watching && this.tickTimer === null) {
      this.lastTickAt = null;
      this.tickTimer = setInterval(() => this.tick(), LINK_TIMING.tick * 1000);
    } else if (!watching && this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    const want = connected && this.options.cursor !== undefined && !this._hidden && !this.systemPaused;
    if (want && this.cursorTimer === null) this.cursorTimer = setInterval(() => this.sampleCursor(), CURSOR.sample * 1000);
    else if (!want && this.cursorTimer !== null) {
      clearInterval(this.cursorTimer);
      this.cursorTimer = null;
    }
  }

  /** Every CURSOR.sample s; `cursor` when it moved, near her or CURSOR.keepalive
   *  since the last, `pointer` at most every CURSOR.pointerInterval when it changed. */
  private sampleCursor(): void {
    if (this.systemPaused || this._hidden) return;
    const c = this.conn, f = c?.frame;
    if (!c?.hello || !f) return;
    const t = now(), g = this.options.cursor!();
    const fresh = t - c.capsulesAt <= CURSOR.fresh;
    const origin = c.capsulesGlobal ? { x: 0, y: 0 } : f;
    const box = capsulesBox(c.capsules), globalBox = box && { ...box, x: box.x + origin.x, y: box.y + origin.y };
    const onBody = capsuleHit({ x: g.x - origin.x, y: g.y - origin.y }, c.capsules);
    sampleKinematics(c, t, g, globalBox, onBody);
    if (c.capabilities.includes('pointer') && t - c.pointerAt >= CURSOR.pointerInterval) {
      const s = c.kinematics.state(t), last = c.pointerSent;
      if (s.hoverMs !== last.hoverMs || s.near !== last.near || s.shake !== last.shake || Math.abs(s.speed - last.speed) >= CURSOR.pointerSpeedStep) {
        c.pointerSent = s;
        c.pointerAt = t;
        this.write(c, { v: 1, type: 'pointer', speed: s.speed, hover_ms: s.hoverMs, near: s.near, shake: s.shake });
      }
    }
    const p = { x: g.x - f.x, y: g.y - f.y }, hp = c.capsulesGlobal ? g : p;
    const grow = CURSOR.margin + CURSOR.near;
    const near = box !== null && hp.x >= box.x - grow && hp.x <= box.x + box.w + grow && hp.y >= box.y - grow && hp.y <= box.y + box.h + grow;
    const moved = this.cursorMovedPending || c.lastPoint === null || c.lastPoint.x !== g.x || c.lastPoint.y !== g.y;
    c.lastPoint = g;
    if (!moved && !near && t - c.lastCursorAt < CURSOR.keepalive) return;
    this.cursorMovedPending = false;
    // Hiding or switching clears `hit`. Dragging holds it true. Otherwise exclude windows
    // above the attached one or a control she lets through, nor while click-through all is on.
    // While a button is held the hit only stays on, and a press held since a hit goes past the pass-through rects.
    const pinnedOff = this._hidden || this.characterRequest !== null;
    const held = this.options.buttonsDown?.() ?? false, heldOnHer = held && c.lastCursor?.hit === true;
    const onCapsules = fresh && onBody &&!c.above.some((b) => boxContains(b, g)) && (!held || heldOnHer)
      && !(c.passThrough.some((b) => boxContains(b, g)) && !heldOnHer);
    const sample = { x: p.x, y: p.y, inside: p.x >= 0 && p.x < f.w && p.y >= 0 && p.y < f.h,
      hit: !pinnedOff && (c.dragging || c.rightHeld || (!this._clickThroughAll && !this._actingThrough && onCapsules)) };
    const last = c.lastCursor;
    const same = last !== null && last.x === sample.x && last.y === sample.y && last.inside === sample.inside && last.hit === sample.hit;
    if (same && t - c.lastCursorAt < CURSOR.keepalive) return;
    c.lastCursor = sample;
    c.lastCursorAt = t;
    this.write(c, { v: 1, type: 'cursor', ...sample });
  }

  /** A mouse move or drag event; the next sample sends a `cursor` when it
   *  differs from the last, without waiting for the keepalive. */
  cursorMoved(): void {
    this.cursorMovedPending = true;
  }

  /** `above` of the attached track's latest `surface` and the current pass-through rects, in global points
   *  as `cursor()` gives; `cursor.hit` is false over either from the next sample. For this connection; false without one. */
  setHitExclusions(rects: { above: Box[]; passThrough: Box[] }): boolean {
    const c = this.conn;
    if (c?.hello == null) return false;
    c.above = rects.above;
    c.passThrough = rects.passThrough;
    return true;
  }

  /** Sends to the handshaken avatar; false without one. */
  send(m: C2aMessage): boolean {
    const c = this.conn;
    return c?.hello != null && this.write(c, m);
  }

  /** False when no avatar has completed the handshake, so the caller stops it by signal. */
  sendQuit(reason: string): boolean {
    return this.send({ v: 1, type: 'quit', reason });
  }

  /** `turnGeneration` goes on the line only when she lists `turn_generation`. */
  stopSpeech(turnGeneration?: number): boolean {
    const m: C2a['stop_speech'] = { v: 1, type: 'stop_speech', reason: 'barge_in' };
    if (turnGeneration !== undefined && this.capabilities.includes('turn_generation')) m.turn_generation = turnGeneration;
    return this.send(m);
  }

  /** Kept for the next connection; hidden also sends the `paused` tier. False without an avatar. */
  setVisible(visible: boolean, send = true): boolean {
    this._hidden = !visible;
    this.syncLinkTimers();
    if (!send) return false;
    const c = this.conn;
    if (c?.hello == null) return false;
    this.command(c, { v: 1, type: 'set_visible', visible }, (r) => { if (visible && r.ok) this.options.onAvatarShown?.(); });
    this.sendFpsTier(c);
    return true;
  }

  /** The anchor (`x` and `y` together), the scale and/or `ground`, points from the bottom of the visible frame up to her
   *  floor's front line; false without any, or an avatar that lists `placement`. */
  sendSetPlacement(p: { x?: number; y?: number; scale?: number; ground?: number }, onResult?: (r: CommandResult) => void): boolean {
    const c = this.conn;
    if ((p.x === undefined) !== (p.y === undefined) || (p.x === undefined && p.scale === undefined && p.ground === undefined)) return false;
    if (c?.hello == null || !c.capabilities.includes('placement')) return false;
    const m: Omit<C2a['set_placement'], 'req'> = { v: 1, type: 'set_placement' };
    if (p.x !== undefined) Object.assign(m, { x: p.x, y: p.y });
    if (p.scale !== undefined) m.scale = p.scale;
    if (p.ground !== undefined) m.ground = p.ground;
    return this.command(c, m, onResult);
  }

  /** Waits while the avatar restarts for her hello, at most LINK_TIMING.relink seconds; stop() ends the wait at once. */
  private linked(): Promise<void> {
    if (this.connected) return Promise.resolve();
    if (this.stopped) return Promise.reject(disconnected());
    return new Promise((resolve, reject) => {
      const end = (e: Error | null) => {
        clearTimeout(timer);
        off();
        this.helloWaits.delete(end);
        if (e === null) resolve();
        else reject(e);
      };
      const timer = setTimeout(() => end(disconnected()), LINK_TIMING.relink * 1000);
      const off = this.on((e) => { if (e.kind === 'hello') end(null); });
      this.helloWaits.add(end);
    });
  }

  private handleActions(m: Actions): void {
    if (m.error !== undefined) {
      for (const w of this.listWaiters) {
        if (w.character !== m.character) continue;
        if (m.error === 'not_ready') {
          w.notReady = true;
        } else {
          this.listWaiters.delete(w);
          w.reject(new ActionFailure('failed', m.error === 'too_large' ? i18n.t('appMain:link.listTooLong') : i18n.t('appMain:link.notSaved')));
        }
      }
      return;
    }
    this.latestActions.set(m.character, m);
    for (const w of this.listWaiters) {
      if (w.character !== m.character) continue;
      this.listWaiters.delete(w);
      w.resolve(m);
    }
    // The user's stored table goes out once when her list differs from it.
    const stored = this.options.remembered?.switches(m.character);
    if (stored && !sameTable(stored, m.switches) && this.send({ v: 1, type: 'set_action_switches', character: m.character, switches: stored })) {
      this.switchQueue.push(null);
    }
  }

  private handlePlayed(m: A2c['action_played'], c: Connection): boolean {
    // `chain` only from a renderer that lists `play_chain`.
    if (m.chain !== undefined && !c.capabilities.includes('play_chain')) return this.accepted(m, 'capability');
    if (this.abandoned.has(m.play_id)) {
      if (m.phase === 'started') this.send({ v: 1, type: 'stop_action', play_id: m.play_id });
      else this.abandoned.delete(m.play_id);
    }
    const play = this.sent.get(m.play_id);
    if (play !== undefined && play === this.newest && m.phase === 'rejected' && m.reason === 'busy' && Date.now() < play.until) {
      play.busy = m;
      play.retry = this.after(LINK_TIMING.playRetry, () => {
        play.retry = null;
        if (this.send(play.message)) play.busy = null;
        else this.giveUp(play, rejected('busy'));
      });
      // A setlist play's held answer comes once it is given up.
      return play.waiter !== null;
    }
    if (play !== undefined) {
      this.sent.delete(m.play_id);
      if (m.phase === 'started') this.live = { playId: m.play_id, id: play.message.id, stopping: false };
      this.settlePlay();
      if (m.phase === 'rejected') play.waiter?.reject(rejected(m.reason ?? ''));
      else play.waiter?.resolve();
    } else if (m.play_id === this.live?.playId && m.phase !== 'started') {
      this.live = null;
      this.settlePlay();
    }
    return true;
  }

  /** Of the play shown, when both sides list `action_transport`. */
  private handleProgress(m: A2c['action_progress'], c: Connection): boolean {
    if (!this.accepted(m, this.both(c, 'action_transport') ? null : 'capability')) return false;
    const shown = this.shown;
    if (shown !== null && m.play_id === shown.playId) {
      this.setProgress({ playId: shown.playId, id: shown.id, t: m.t_s, duration: m.duration_s, paused: m.paused });
    }
    return true;
  }

  private setProgress(p: ActionProgress | null): void {
    if (p === null && this.progress === null) return;
    this.progress = p;
    this.emit({ kind: 'actionProgress', progress: p });
  }

  /** Her last progress of the play shown; null once it ended or before she reports one. */
  get actionProgress(): ActionProgress | null { return this.progress; }

  /** The action of the play shown; null when none is. */
  get playingAction(): string | null { return this.shown?.id ?? null; }

  /** Each play sent and not answered yet, and the one she plays; `stopAction(playId)` ends any of them. */
  get livePlays(): { playId: string; id: string }[] {
    const sent = [...this.sent.values()].map((p) => ({ playId: p.message.play_id, id: p.message.id }));
    return this.live === null ? sent : [{ playId: this.live.playId, id: this.live.id }, ...sent];
  }

  /** The newest play sent until her answer to it, else the one she plays. */
  private get shown(): { playId: string; id: string } | null {
    const p = this.newest;
    return p === undefined ? this.live : { playId: p.message.play_id, id: p.message.id };
  }

  private get newest(): SentPlay | undefined { return [...this.sent.values()].at(-1); }

  /** Pauses, resumes or seeks to `at` seconds the play shown; resolves on her `ack` ok. */
  controlAction(op: TransportOp, at?: number): Promise<void> {
    const c = this.listing('action_transport');
    if (c === null) return Promise.reject(unsupported());
    const shown = this.shown;
    if (shown === null) return Promise.reject(new ActionFailure('not_playing', i18n.t('appMain:link.notPlaying')));
    const m: Omit<C2a['control_action'], 'req'> = { v: 1, type: 'control_action', play_id: shown.playId, op };
    if (op === 'seek') m.at_s = at;
    return new Promise((resolve, reject) => {
      const refused = new ActionFailure('failed', i18n.t('appMain:link.notDone'));
      const sent = this.command(c, m, (r) => {
        if (r.ok) return resolve();
        reject(r.reason === 'timeout' ? timedOut() : r.reason === 'disconnected' ? disconnected()
          : r.reason === 'busy' ? new ActionFailure('busy', i18n.t('appMain:link.dragged')) : refused);
      });
      if (!sent) reject(refused);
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
      const timer = setTimeout(() => {
        if (!this.listWaiters.delete(w)) return;
        reject(w.notReady ? new ActionFailure('not_ready', i18n.t('appMain:link.loading')) : timedOut());
      }, LINK_TIMING.reply * 1000);
      const w = { character, notReady: false, resolve: (a: Actions) => { clearTimeout(timer); resolve(a); },
        reject: (e: Error) => { clearTimeout(timer); reject(e); } };
      this.listWaiters.add(w);
    });
  }

  /** Resolves once the avatar reports `started`; `loop` goes on the line only when it lists `action_loop`. The
   *  user's play comes first: agentd gives her body up before it, and a `busy` answer, a sit or walk still ending, is
   *  asked again until LINK_TIMING.playBusy is over or a newer play is sent. */
  async playAction(character: string, id: string, speed: ActionSpeed, loop: boolean): Promise<void> {
    await this.linked();
    if (!this.capabilities.includes('actions')) throw unsupported();
    if (loop && !this.capabilities.includes('action_loop')) throw unsupported();
    let timer: ReturnType<typeof setTimeout> | undefined;
    return new Promise((resolve, reject) => {
      const play = this.sendPlay(character, id, speed, loop, { resolve: () => { clearTimeout(timer); resolve(); },
        reject: (e) => { clearTimeout(timer); reject(e); } });
      if (play === null) return reject(unsupported());
      timer = setTimeout(() => {
        play.waiter = null;
        reject(timedOut());
      }, LINK_TIMING.playStart * 1000);
    });
  }

  /** playAction for the setlist, which follows the `action_played` messages itself: sends at once and returns the play id,
   *  null when nothing was sent. agentd gives her body up before it, and a `busy` answer is sent again with the same id until
   *  LINK_TIMING.playBusy is over or a newer play is sent; only the answer after that comes as a message. */
  playListed(character: string, id: string, speed: ActionSpeed, loop: boolean): string | null {
    if (!this.capabilities.includes('actions') || (loop && !this.capabilities.includes('action_loop'))) return null;
    return this.sendPlay(character, id, speed, loop, null)?.message.play_id ?? null;
  }

  /** A user `play_action`, after agentd gives her body up; the plays waiting out `busy` are given up first. Null when not sent. */
  private sendPlay(character: string, id: string, speed: ActionSpeed, loop: boolean, waiter: SentPlay['waiter']): SentPlay | null {
    for (const p of [...this.sent.values()]) if (p.busy !== null) this.giveUp(p, rejected('busy'));
    const message: C2a['play_action'] = { v: 1, type: 'play_action', play_id: this.nextPlayId(), character, id, speed };
    if (loop) message.loop = true;
    this.holding = true;
    this.options.onUserPlay?.(true);
    const play: SentPlay = { message, until: Date.now() + LINK_TIMING.playBusy * 1000 * (this.options.timeScale ?? 1),
      retry: null, busy: null, waiter };
    const sent = this.send(message);
    if (sent) this.sent.set(message.play_id, play);
    this.settlePlay();
    return sent ? play : null;
  }

  /** `play` will not start, its playAction failing with `failure`: one on the line is stopped if it starts, and a setlist
   *  play's held `busy` answer comes as a message. */
  private giveUp(play: SentPlay, failure: Error): void {
    this.sent.delete(play.message.play_id);
    if (play.retry !== null) clearTimeout(play.retry);
    if (play.busy === null) this.abandoned.add(play.message.play_id);
    else if (play.waiter === null) this.emit({ kind: 'message', message: play.busy });
    play.waiter?.reject(failure);
  }

  /** After `sent` or `live` changed: a progress of a play no longer shown goes, and agentd has her body back once no play
   *  is shown. */
  private settlePlay(): void {
    const shown = this.shown;
    if (this.progress !== null && this.progress.playId !== shown?.playId) this.setProgress(null);
    if (shown !== null || !this.holding) return;
    this.holding = false;
    this.options.onUserPlay?.(false);
  }

  private nextPlayId(): string {
    return `e-${process.pid}-${Date.now().toString(36)}-${++this.playCounter}`;
  }

  private after(seconds: number, fn: () => void): ReturnType<typeof setTimeout> {
    return setTimeout(fn, seconds * 1000 * (this.options.timeScale ?? 1));
  }

  /** Asks her to switch, with the character's remembered look; the reply or the LINK_TIMING.character timeout comes as a `character` event. */
  sendSetCharacter(id: string, appearance: string | null): boolean {
    const c = this.conn;
    if (c?.hello == null) return false;
    const m: C2a['set_character'] = { v: 1, type: 'set_character', id };
    if (appearance !== null) m.appearance = appearance;
    const hidden = c.capabilities.includes('layers') ? this.options.remembered?.hiddenLayers(id) : null;
    if (hidden) m.hidden_layers = hidden;
    // Every remembered appearance of the new character, left out when the line would not fit.
    const mods = c.capabilities.includes('mod_settings') ? this.options.remembered?.modSettings(id) ?? {} : {};
    if (Object.keys(mods).length > 0) {
      m.mod_settings = mods;
      if (new TextEncoder().encode(`${JSON.stringify(m)}\n`).length > MAX_LINE) {
        this.options.log(`set_character id=${id} mod_settings left out: over ${MAX_LINE} bytes`);
        delete m.mod_settings;
      }
    }
    if (this.characterRequest) clearTimeout(this.characterRequest.timer);
    const timer = this.after(LINK_TIMING.character, () => {
      if (this.characterRequest?.timer !== timer) return;
      this.characterRequest = null;
      this.timedOutCharacter = id;
      this.options.log(`set_character id=${id} timed out`);
      this.emit({ kind: 'character', event: { kind: 'failed', id, reason: 'switch_timeout' } });
    });
    this.characterRequest = { id, timer };
    return this.write(c, m);
  }

  /** The reply or the 10 s timeout comes as an `appearance` event. */
  sendSetAppearance(id: string): boolean {
    const c = this.conn;
    if (c?.hello == null) return false;
    if (this.appearanceRequest) clearTimeout(this.appearanceRequest.timer);
    const timer = this.after(LINK_TIMING.appearance, () => {
      if (this.appearanceRequest?.timer !== timer) return;
      this.appearanceRequest = null;
      this.options.log(`set_appearance id=${id} timed out`);
      this.emit({ kind: 'appearance', event: { kind: 'failed', id, reason: 'timeout' } });
    });
    this.appearanceRequest = { id, timer };
    return this.write(c, { v: 1, type: 'set_appearance', id });
  }

  /** The whole hidden set, when she lists `layers`; the reply or the 10 s timeout comes as a `layers` event. */
  sendSetLayers(hidden: string[]): boolean {
    const c = this.conn;
    if (c?.hello == null || !c.capabilities.includes('layers')) return false;
    if (this.layersRequest) clearTimeout(this.layersRequest.timer);
    const timer = this.after(LINK_TIMING.appearance, () => {
      if (this.layersRequest?.timer !== timer) return;
      this.layersRequest = null;
      this.options.log(`set_layers hidden=${hidden.join(',')} timed out`);
      this.emit({ kind: 'layers', event: { kind: 'failed', hidden, reason: 'timeout' } });
    });
    this.layersRequest = { hidden, timer };
    return this.write(c, { v: 1, type: 'set_layers', hidden });
  }

  /** Sends the character's whole table and returns her `action_switches`, at most 2 s later. */
  async saveSwitches(character: string, switches: Record<string, boolean>): Promise<SwitchReply> {
    if (!this.capabilities.includes('actions') || !this.send({ v: 1, type: 'set_action_switches', character, switches })) throw unsupported();
    return new Promise((resolve, reject) => {
      const w = { resolve: (r: SwitchReply) => { clearTimeout(timer); resolve(r); }, reject: (e: Error) => { clearTimeout(timer); reject(e); } };
      const timer = this.after(LINK_TIMING.reply, () => {
        const at = this.switchQueue.indexOf(w);
        // A reply that comes late still takes this place in the queue.
        if (at >= 0) this.switchQueue[at] = null;
        reject(timedOut());
      });
      this.switchQueue.push(w);
    });
  }

  /** One appearance's whole set; resolves with her `mod_settings` of the same `req`, which follows its `ack`. */
  setModSettings(character: string, appearance: string, values: ModValues): Promise<ModReceipt> {
    const c = this.conn;
    if (c?.hello == null || !c.capabilities.includes('mod_settings')) {
      return Promise.reject(new ActionFailure('failed', i18n.t('appMain:link.modUnsupported')));
    }
    return this.sendModSettings(c, character, appearance, values);
  }

  private sendModSettings(c: Connection, character: string, appearance: string, values: ModValues): Promise<ModReceipt> {
    const req = c.nextReq++;
    return new Promise((resolve, reject) => {
      const timer = this.after(LINK_TIMING.ack, () => {
        const open = this.modRequests.get(req);
        if (!open) return;
        this.modRequests.delete(req);
        this.options.log(`set_mod_settings timeout req=${req} acked=${open.acked}`);
        reject(timedOut());
      });
      this.modRequests.set(req, { acked: false, resolve: (r) => { clearTimeout(timer); resolve(r); },
        reject: (e) => { clearTimeout(timer); reject(e); } });
      this.write(c, { v: 1, type: 'set_mod_settings', req, character, appearance, values });
    });
  }

  /** Stops the play shown, or `playId` when it is a play sent or the one she plays; does nothing otherwise. Plays sent and
   *  not started yet, every one when no `playId` is given, are given up instead; the one she plays then stays shown. */
  stopAction(playId?: string): void {
    const plays = playId === undefined ? [...this.sent.values()] : [this.sent.get(playId)].filter((p): p is SentPlay => p !== undefined);
    const live = this.live !== null && (playId === undefined ? plays.length === 0 : playId === this.live.playId) ? this.live : null;
    // A play waiting out `busy` is not on the line; one that is needs a stop if it starts.
    if ((live !== null || plays.some((p) => p.busy === null)) && !this.capabilities.includes('action_loop')) throw unsupported();
    for (const p of plays) this.giveUp(p, new ActionFailure('stopped', i18n.t('appMain:collaboration.interrupted')));
    this.settlePlay();
    if (live === null || live.stopping) return;
    if (!this.send({ v: 1, type: 'stop_action', play_id: live.playId })) throw unsupported();
    live.stopping = true;
  }

  /** The handshaken connection when both sides list each of `capabilities`; null otherwise. */
  private listing(...capabilities: string[]): Connection | null {
    const c = this.conn;
    return c?.hello != null && capabilities.every((x) => this.both(c, x)) ? c : null;
  }

  /** The whole window list; only the newest queued one goes out. */
  sendSurfaces(seq: number, windows: SurfaceWindow[]): boolean {
    const c = this.listing('surfaces');
    return c !== null && this.write(c, { v: 1, type: 'surfaces', seq, windows });
  }

  /** One tracked window; only the newest queued one of a `track_id` goes out. `above` needs `layering`. */
  sendSurface(s: SurfaceUpdate): boolean {
    const c = this.listing('surfaces');
    if (c === null || ('window' in s && s.window.above !== undefined && !this.both(c, 'layering'))) return false;
    return this.write(c, { v: 1, type: 'surface', ...s });
  }

  /** The covering window, or null when she is no longer covered; in order. */
  sendCovered(w: { window_id: number; generation: number; frame: Box } | null): boolean {
    const c = this.listing('opacity');
    return c !== null && this.write(c, { v: 1, type: 'covered', ...(w ?? { window_id: null }) });
  }

  sendWindowPlay(pose: import('../../common/window-scene.ts').WindowPose): boolean {
    const c = this.listing('window_play');
    return c !== null && this.write(c, { v: 1, type: 'window_play', ...pose });
  }

  /** All current rects in global points, `[]` to clear; in order. */
  sendPassThrough(rects: Box[]): boolean {
    const c = this.listing('pass_through');
    return c !== null && this.write(c, { v: 1, type: 'pass_through', rects });
  }

  /** `open` before a panel shows beside her, `close` with the same token as it goes. */
  sendPresent(token: string, side: C2a['present']['side'], phase: C2a['present']['phase']): boolean {
    const c = this.conn;
    return c?.hello != null && this.write(c, { v: 1, type: 'present', token, side, phase });
  }

  /** Streams a real-time retargeted skeletal/face pose frame over C3 without `req`. */
  sendLivePose(pose: LivePosePayload): boolean {
    const c = this.listing('live_pose');
    return c !== null && this.write(c, { v: 1, type: 'live_pose', ...pose });
  }

  private sendTouchSettings(c: Connection): boolean {
    const s = this.options.touchSettings;
    if (!s || !this.both(c, 'touch')) return false;
    const { regions, pat, pinch, greet } = s();
    return this.write(c, { v: 1, type: 'touch_settings', regions, pat, pinch, greet });
  }

  /** `touchSettings()` changed; sent again when both sides list `touch`, as at each hello. */
  touchSettingsChanged(): boolean {
    const c = this.conn;
    return c?.hello != null && this.sendTouchSettings(c);
  }

  /** The groups in `payload`; camera fields of a capability she does
   *  not list are left out and `yaw` is clamped to [-90, 90] without `camera_free`; `dof`, `photo` are left
   *  out without theirs (false when no group is left). `onResult` as command's. */
  sendSetRender(payload: Record<string, unknown>, onResult?: (r: CommandResult) => void): boolean {
    const c = this.listing('render_live');
    if (c === null) return false;
    // The payload's groups come from settings (camera-model.ts), which build them untyped.
    const m = { ...payload, v: 1, type: 'set_render' } as Omit<C2a['set_render'], 'req'>;
    if (m.camera !== undefined) {
      const camera = { ...m.camera };
      if (!this.both(c, 'camera_free')) {
        for (const key of ['zoom', 'sway', 'closeup', 'live'] as const) delete camera[key];
        if (typeof camera.yaw === 'number') camera.yaw = Math.min(Math.max(camera.yaw, -90), 90);
      }
      if (!this.both(c, 'camera_track')) delete camera.track;
      if (!this.both(c, 'camera_bust')) delete camera.framing;
      if (!this.both(c, 'camera_lens')) {
        for (const key of ['distance', 'fov', 'head', 'size', 'rise', 'cover', 'edge'] as const) delete camera[key];
      }
      if (Object.keys(camera).length === 0) return false;
      m.camera = camera;
      // A live sample still waiting would land after this camera; its timer finds nothing and sends nothing.
      c.cameraLivePending = null;
    }
    if (!this.both(c, 'photo')) {
      delete m.dof;
      delete m.photo;
    }
    return this.command(c, m, onResult);
  }

  /** A sample of a gesture in progress, without `req`; samples within
   *  LINK_TIMING.cameraLive of the last one sent merge into the newest, which goes out then. `zoom` is 全身's; `lens`, 半身's
   *  camera and box, only when both list `camera_lens`. */
  sendCameraLive(yaw: number, pitch: number, zoom?: number, lens?: { distance: number; fov: number; head?: number; size?: number; rise?: number; cover?: boolean }): boolean {
    const c = this.listing('render_live', 'camera_free');
    if (c === null) return false;
    const camera = { yaw, pitch, ...(zoom !== undefined && { zoom }), live: true, ...(lens !== undefined && this.both(c, 'camera_lens') && lens) };
    const m: C2a['set_render'] = { v: 1, type: 'set_render', camera };
    const wait = LINK_TIMING.cameraLive - (now() - c.cameraLiveAt);
    if (c.cameraLivePending === null && wait <= 0) {
      c.cameraLiveAt = now();
      return this.write(c, m);
    }
    if (c.cameraLivePending === null) {
      setTimeout(() => {
        const pending = c.cameraLivePending;
        if (pending === null || this.conn !== c) return;
        c.cameraLivePending = null;
        c.cameraLiveAt = now();
        this.write(c, pending);
      }, wait * 1000);
    }
    c.cameraLivePending = m;
    return true;
  }

  /** Asks for, or ends, the conversation close-up. */
  sendCloseup(on: boolean): boolean {
    const c = this.listing('render_live', 'camera_free');
    return c !== null && this.command(c, { v: 1, type: 'set_render', camera: { closeup: on } });
  }

  /** `id` null goes back to automatic. `onResult` as command's. */
  sendSetPose(id: string | null, lock: boolean, onResult?: (r: CommandResult) => void): boolean {
    const c = this.listing('poses');
    if (c === null || this.character === null) return false;
    return this.command(c, { v: 1, type: 'set_pose', character: this.character, id, lock }, onResult);
  }

  /** Opens the room package at the absolute directory `open` with her at `station`, or closes the open room. False unless
   *  both sides list `room_switch`; `onResult` as command's within LINK_TIMING.room, with the ack, whose open carries her
   *  seat. */
  sendRoom(r: { open: string; station: string; stage: 'band' } | { close: true },
    onResult?: (r: CommandResult, ack: A2c['ack'] | null) => void): boolean {
    const c = this.listing('room_switch');
    return c !== null && this.command(c, { v: 1, type: 'room', ...r }, onResult, LINK_TIMING.room);
  }

  /** `set_presentation`: `input` holds `weather`, `expression`, `face_effect`, `facial_animation`,
   *  `valid_for_seconds`; the answer comes as onPresentationState. */
  sendSetPresentation(req: number, character: string, input: Omit<C2a['set_presentation'], 'v' | 'type' | 'req' | 'character'>): boolean {
    const c = this.listing('presentation');
    if (c === null || !Number.isInteger(req) || req < 0 || character === '') return false;
    return this.write(c, { ...input, v: 1, type: 'set_presentation', req, character });
  }

  /** `character`'s whole set; resolves with her `motion_overrides` of the same `req`, which follows its `ack`,
   *  within LINK_TIMING.ack. A line over MAX_LINE is not sent. */
  setMotionOverrides(character: string, overrides: MotionOverrides): Promise<MotionOverridesReceipt> {
    const c = this.listing('motion_overrides');
    if (c === null || !c.capabilities.includes('actions')) {
      return Promise.reject(new ActionFailure('failed', i18n.t('appMain:shared.motionsUnsupported')));
    }
    const req = c.nextReq;
    const m: C2a['set_motion_overrides'] = { v: 1, type: 'set_motion_overrides', req, character, chains: overrides.chains, pools: overrides.pools,
      blend_in: overrides.blend_in };
    if (Buffer.byteLength(JSON.stringify(m)) + 1 > MAX_LINE) {
      this.options.log(`set_motion_overrides character=${character} not sent: over ${MAX_LINE} bytes`);
      return Promise.reject(new ActionFailure('failed', i18n.t('appMain:link.overridesTooLarge')));
    }
    c.nextReq += 1;
    return new Promise((resolve, reject) => {
      const timer = this.after(LINK_TIMING.ack, () => {
        const open = this.overrideRequests.get(req);
        if (!open) return;
        this.overrideRequests.delete(req);
        this.options.log(`set_motion_overrides timeout req=${req} acked=${open.acked}`);
        reject(timedOut());
      });
      this.overrideRequests.set(req, { acked: false, resolve: (r) => { clearTimeout(timer); resolve(r); },
        reject: (e) => { clearTimeout(timer); reject(e); } });
      this.write(c, m);
    });
  }

  /** The chain from `start` once; `speed` goes on the line when given. `onResult` gets its `ack` as command's;
   *  `action_played` with `chain` follows an ok one. */
  playChain(playId: string, character: string, start: string, speed?: ActionSpeed, onResult?: (r: CommandResult) => void): boolean {
    const c = this.listing('play_chain');
    if (c === null || !c.capabilities.includes('actions')) return false;
    const m: Omit<C2a['play_chain'], 'req'> = { v: 1, type: 'play_chain', play_id: playId, character, start };
    if (speed !== undefined) m.speed = speed;
    return this.command(c, m, onResult);
  }

  /** Resolves with the file name and pixel size of her `captured`, which follows the `ack` of the same `req`,
   *  within LINK_TIMING.capture. Fails with code `unsupported`, `busy`, `failed` or `timeout`. */
  capture(): Promise<{ file: string; width: number; height: number }> {
    const c = this.listing('capture');
    if (c === null) return Promise.reject(new ActionFailure('unsupported', 'unsupported'));
    const req = c.nextReq;
    const m: C2a['capture'] = { v: 1, type: 'capture', req, background: 'transparent' };
    c.nextReq += 1;
    return new Promise((resolve, reject) => {
      const timer = this.after(LINK_TIMING.capture, () => {
        const open = this.captures.get(req);
        if (!open) return;
        this.captures.delete(req);
        this.options.log(`capture timeout req=${req} acked=${open.acked}`);
        reject(new ActionFailure('timeout', 'timeout'));
      });
      this.captures.set(req, { acked: false, resolve: (r) => { clearTimeout(timer); resolve(r); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.write(c, m);
    });
  }

  /** Resolves with the ids of the looks her `captured_looks` says were written, which follows the `ack` of the same `req`,
   *  within LINK_TIMING.looks. Fails with code `unsupported`, `busy`, `failed` or `timeout`. */
  captureLooks(r: LooksRequest): Promise<string[]> {
    const c = this.listing('capture_looks');
    if (c === null) return Promise.reject(new ActionFailure('unsupported', 'unsupported'));
    const req = c.nextReq;
    c.nextReq += 1;
    return new Promise((resolve, reject) => {
      const timer = this.after(LINK_TIMING.looks, () => {
        const open = this.lookCaptures.get(req);
        if (!open) return;
        this.lookCaptures.delete(req);
        this.options.log(`capture_looks timeout req=${req} acked=${open.acked}`);
        reject(new ActionFailure('timeout', 'timeout'));
      });
      this.lookCaptures.set(req, { acked: false, resolve: (w) => { clearTimeout(timer); resolve(w); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.write(c, { v: 1, type: 'capture_looks', req, ...r });
    });
  }
}
