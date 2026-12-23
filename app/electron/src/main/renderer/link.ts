// The Companion's end of C3: on macOS it listens on <support>/run/avatar.sock and the renderer connects; on Windows it dials
// the named pipe the renderer creates, while a renderer process runs. One connection at a time.
import { chmodSync, lstatSync, mkdirSync, rmSync } from 'node:fs';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { i18n } from '../../common/i18n.ts';
import { MAX_SOCKET_PATH, runEndpoint } from '../../common/agentd.ts';
import {
  type Actions, type AvatarHello, type BodyAction, type BodyState, type Box, boxContains, type CompanionBuild,
  COMPANION_CAPABILITIES, companionHello, CURSOR,
  CursorKinematics, decodeLine, type Body, detailOf, encodeLine, type Failure, failureOf, helloFallback, type MotionOverridesReceipt,
  type PointerState, type ReactionTrigger, SPEECH_CANCEL_REASONS, TERMINAL_BEHAVIOR_PHASES,
  fpsTier, LineFramer, MAX_LINE, type Stats, type UserFps, Watchdog,
} from '../../common/c3.ts';
import { type A2c, type A2cMessage, a2cProblem, type C2a, type C2aMessage, isA2c } from '../../common/c3.generated.ts';
import { type AppearanceOption, type LayerOption, type ModReceipt, type ModValues, type SwitchReply } from '../../common/looks.ts';
import { type ErrorInput, LineLimiter } from '../../common/error-record.ts';
import type { SurfaceUpdate, SurfaceWindow } from '../../common/surfaces.ts';
import type { CharacterEvent } from '../../common/switch.ts';
import type { WindowPose } from '../../common/window-scene.ts';
import { AvatarBody } from './body.ts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';

export const hostSocketPath = (supportDir: string, uid: number): string => runEndpoint(supportDir, 'avatar', 'mac', uid);

/** Passed to the Windows renderer as `--agentic-complex-host-socket`. */
export const hostPipePath = (supportDir: string): string => runEndpoint(supportDir, 'avatar', 'windows', 0);

/** The character page's preview pipe, which this shell's process `pid` creates (`--agentic-complex-preview-rendezvous`). */
export const previewPipePath = (supportDir: string, pid: number): string => runEndpoint(supportDir, `preview-${pid}`, 'windows', 0);

export type LinkEvent =
  | { kind: 'hello'; hello: AvatarHello }
  | { kind: 'message'; message: A2cMessage }
  | { kind: 'lost'; reason: string }
  | { kind: 'watchdog'; pid: number; reason: string }
  | { kind: 'character'; event: CharacterEvent }
  | { kind: 'appearance'; event: AppearanceEvent }
  | { kind: 'layers'; event: LayersEvent }
  | { kind: 'actionProgress'; progress: ActionProgress | null };

/** Where the play shown stands, `t` of `duration` seconds into the clip playing now. */
export interface ActionProgress { playId: string; id: string; t: number; duration: number; paused: boolean }
export type TransportOp = 'pause' | 'resume' | 'seek';

type AppearanceEvent =
  | { kind: 'list'; character: string; current: string | null; options: AppearanceOption[]; atHello: boolean }
  | { kind: 'changed'; id: string }
  | { kind: 'failed'; id: string; reason: string };
type LayersEvent =
  | { kind: 'list'; character: string; layers: LayerOption[]; hidden: string[]; atHello: boolean }
  | { kind: 'changed'; hidden: string[] }
  | { kind: 'failed'; hidden: string[]; reason: string };

/** What the shell remembers of a character: sent with `set_character` and on each `actions`. */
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
/** The failure of a request that ended with `why`: an `ack`'s error, `timeout` or `disconnected`. */
const refusal = (why: string, busy: string, other: string) => (why === 'timeout' ? timedOut() : why === 'disconnected' ? disconnected()
  : new ActionFailure('failed', why === 'busy' ? busy : other));
const captureFailure = (why: string) => new ActionFailure(['busy', 'unsupported', 'timeout'].includes(why) ? why : 'failed', why);

/** Seconds. `room` acks after its fades, the load and the first frame, a close after her leave chain. */
export const LINK_TIMING = { tick: 0.1, ack: 2, reply: 2, playStart: 35, relink: 20, reconnect: 0.5, character: 20,
  appearance: 10, capture: 10, looks: 60, cameraLive: 1 / 30, playBusy: 10, playRetry: 0.25, room: 15 } as const;
/** A gap between ticks over this, in seconds, is the main process stalled, not the renderer; well above timer jitter under load. */
const TICK_STALL = 1;

/** `at` in global points. */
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
interface TouchSettings { regions: boolean; pat: boolean; pinch: boolean; greet: boolean }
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
/** The ops send these messages. */
export const MOTION_OFFERS: readonly OfferedCapability[] = ['motion_overrides', 'play_chain', 'action_transport'];
/** 拍照's window sends `capture`; `photo` lets `set_render` carry `photo`. */
export const CAPTURE_OFFERS: readonly OfferedCapability[] = ['render_live', 'photo', 'capture'];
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
  /** Her window came to the front: a renderer that is not hidden said hello, or acked a `set_visible` true. */
  onAvatarShown?(): void;
  /** Gets each message the contract rejects. */
  recordError?(e: ErrorInput): void;
  remembered?: Remembered;
  /** Scales the reply timeouts; tests shorten them with it. */
  timeScale?: number;
  /** The pointer in C3 global points; with it the link sends `cursor` and lists `pointer`. */
  cursor?(): { x: number; y: number };
  /** A mouse button is held. */
  buttonsDown?(): boolean;
  /** `trace_epoch`, monotonic across restarts; needed with onTrace. */
  traceEpoch?(): number;
  /** Each receiver below lists its message's capability (companionList) and gets the message without `v` and `type`. */
  onTrace?(events: A2c['trace']['events']): void;
  onBehaviorReceipt?(receipt: Body<A2c['behavior_receipt']>): void;
  onMotionState?(state: Body<A2c['motion_state']>): void;
  onBodyState?(state: BodyState): void;
  onBodyAction?(action: BodyAction): void;
  onUnitState?(state: Body<A2c['unit_state']>): void;
  /** True before the user's `play_action`: agentd gives her body up; false once no user play is asked for or plays. */
  onUserPlay?(playing: boolean): void;
  onMotionRequest?(request: Body<A2c['motion_request']>): void;
  onClick?(e: ClickEvent): void;
  onPresentationState?(state: Body<A2c['presentation_state']>): void;
  /** `reason` is agentd's `/speech/cancel` one. */
  onSpeechCancelled?(speechId: string, reason: string): void;
  /** At a drop, `interrupted` `connection_lost` for each speech still open. */
  onPlayback?(body: Body<A2c['playback']>): void;
  onSurfaceTrack?(e: SurfaceTrackEvent): void;
  onDrop?(d: DropEvent): void;
  onDragBegin?(): void;
  /** A drag of hers ended at `at`, in global points; `excludedPids` are her renderer's and this shell's. */
  onDragRelease?(at: { x: number; y: number }, excludedPids: readonly number[]): void;
  onReaction?(trigger: ReactionTrigger): void;
  onMotionStroke?(token: string, clip: string): void;
  onPoseState?(s: PoseState): void;
  onCameraGesture?(g: CameraGesture): void;
  /** Each one after its `down`. */
  onRightDrag?(e: RightDragEvent): void;
  /** Each change, and false when the link that said true ends. */
  onMoving?(moving: boolean): void;
  touchSettings?(): TouchSettings;
  /** config.json `sound_output_device`; empty: the system's default. */
  soundOutput?(): string;
  /** Each `set_action_switches` and `set_motion_overrides` written, with the character it is for. */
  onMotionSettings?(character: string): void;
  /** The character when `hello.character` is omitted or empty. */
  defaultCharacter?: () => string | null;
  /** Listed after the others, for a caller that sends their messages. */
  offers?: readonly OfferedCapability[];
}

class Connection {
  readonly socket: Socket;
  readonly framer = new LineFramer();
  hello: AvatarHello | null = null;
  watchdog: Watchdog | null = null;
  /** `heartbeat stale` and `rejected type=…` lines, at most one a minute each. */
  readonly lines = new LineLimiter();
  /** Request ids are numbered per connection. */
  nextReq = 1;
  placement: A2c['placement'] | null = null;
  stats: Stats | null = null;
  readonly body = new AvatarBody();
  windowNumber: number | null = null;
  capsulesAt = -Infinity;
  dragging = false;
  /** Between a `right_drag` `down` and its `up`. */
  rightHeld = false;
  moving = false;
  /** Where `cursor.hit` stays false, in global points (setHitExclusions). */
  above: Box[] = [];
  passThrough: Box[] = [];
  /** When the last `camera.live` sample went out, and the newest one waiting for its turn. */
  cameraLiveAt = -Infinity;
  cameraLivePending: C2a['set_render'] | null = null;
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
const sameTable = (a: Record<string, boolean>, b: Record<string, boolean>) =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => b[k] === v);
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

/** The largest rect protocol/C3-host-ipc/messages/rect.json takes, around the main screen's corner. */
const EVERYWHERE: Box[] = [{ x: -50_000, y: -50_000, w: 100_000, h: 100_000 }];

/** What the link lists in its hello: a receiver's capability only when the receiver is given, then `offers`. */
function companionList(o: LinkOptions): string[] {
  const given: [string, unknown][] = [['trace', o.onTrace], ['behavior_receipt', o.onBehaviorReceipt], ['pointer', o.cursor],
    ['motion_requests', o.onMotionRequest], ['presentation', o.onPresentationState], ['drop', o.onDrop], ['reactions', o.onReaction],
    ['touch', o.touchSettings], ['poses', o.onPoseState], ['camera_gesture', o.onCameraGesture], ['surfaces', o.onSurfaceTrack],
    ['opacity', o.onSurfaceTrack], ['layering', o.onSurfaceTrack], ['window_play', o.onSurfaceTrack], ['right_drag', o.onRightDrag], ['moving', o.onMoving]];
  return [...COMPANION_CAPABILITIES, ...given.filter(([, receiver]) => receiver !== undefined).map(([name]) => name), ...o.offers ?? []];
}

/** `m` without `v` and `type`. */
function body<M extends A2cMessage>({ v: _v, type: _type, ...rest }: M): Body<M> {
  return rest;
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

/** A command until its `ack`, or with `reply` until the message of that type which follows an ok `ack`. */
interface OpenRequest {
  type: string;
  reply?: A2cMessage['type'];
  acked: boolean;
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
  private cursorTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private rendererRunning = false;
  /** `now()` at the last rendererStarted, for the watchdog's startup grace. */
  private rendererStartedAt: number | null = null;
  private listeners = new Set<(e: LinkEvent) => void>();
  listening = false;
  /** Why a unix start did not listen: `pipe_in_use` when another process holds the socket, else `link_start_failed`. */
  startFailure: Failure | null = null;
  readonly companionCapabilities: string[];
  private readonly requests = new Map<number, OpenRequest>();
  /** Kept across reconnects, as the next three. */
  hidden = false;
  private allThrough = false;
  private acting = false;
  private systemPaused = false;
  currentCharacter: string | null = null;
  currentAppearance: string | null = null;
  lastPipeline: A2c['pipeline'] | null = null;
  /** Her appearances and outfit layers as she last reported them. */
  appearances: AppearanceOption[] = [];
  layers: LayerOption[] = [];
  hiddenLayers: string[] = [];
  /** The last list without an error per character; dropped with the link. */
  private latestActions = new Map<string, Actions>();
  private listWaiters = new Set<{ character: string; notReady: boolean; resolve(a: Actions): void; reject(e: Error): void }>();
  /** Each play sent, by `play_id`, until her first answer to it that is not a `busy` asked again; the newest last. */
  private readonly sent = new Map<string, SentPlay>();
  /** The sent play that reported `started`, until a final `action_played` of it; `stopping` once a `stop_action` went. */
  private live: { playId: string; id: string; stopping: boolean } | null = null;
  /** Plays stopAction gave up before any answer to them: a `started` of one is stopped, until a final answer. */
  private readonly abandoned = new Set<string>();
  /** onUserPlay said true last. */
  private holding = false;
  /** Her last progress of the play shown; null once it ended or before she reports one. */
  actionProgress: ActionProgress | null = null;
  private playCounter = 0;
  private characterRequest: { id: string; timer: ReturnType<typeof setTimeout> } | null = null;
  private timedOutCharacter: string | null = null;
  private appearanceRequest: { id: string; timer: ReturnType<typeof setTimeout> } | null = null;
  private layersRequest: { hidden: string[]; timer: ReturnType<typeof setTimeout> } | null = null;
  /** One entry per `set_action_switches` sent, oldest first; null for one sent on a list. */
  private switchQueue: ({ resolve(r: SwitchReply): void; reject(e: Error): void } | null)[] = [];

  constructor(options: LinkOptions) {
    this.options = options;
    this.companionCapabilities = companionList(options);
  }

  get path(): string { return this.options.path; }
  get connected(): boolean { return this.conn !== null; }
  get hello(): AvatarHello | null { return this.conn?.hello ?? null; }
  get capabilities(): string[] { return this.hello?.capabilities ?? []; }
  /** A speech she reported `started` on the current connection has not ended. */
  get speaking(): boolean { return (this.conn?.openSpeech.size ?? 0) > 0; }
  get lastStats(): Stats | null { return this.conn?.stats ?? null; }
  get lastPlacement(): A2c['placement'] | null { return this.conn?.placement ?? null; }
  /** Her window's last `window_frame` in global points. */
  get avatarFrame(): Box | null { return this.conn?.body.frame ?? null; }
  get avatarWindowNumber(): number | null { return this.conn?.windowNumber ?? null; }
  /** Her hit capsules' bounding box in global points. */
  get avatarBodyBox(): Box | null { return this.conn?.body.box ?? null; }
  get appearanceSwitching(): boolean { return this.appearanceRequest !== null; }
  get layersSwitching(): boolean { return this.layersRequest !== null; }
  get characterSwitching(): boolean { return this.characterRequest !== null; }
  /** `hit` of the last `cursor` sent on the current connection. */
  get lastCursorHit(): boolean { return this.conn?.lastCursor?.hit === true; }
  /** The windows she is drawn behind (setHitExclusions' `above`), in global points. */
  get coveredBy(): readonly Box[] { return this.conn?.above ?? []; }

  /** 临时全部点穿: `cursor.hit` is false and `pass_through` covers every screen while on; a drag under way goes on. */
  get clickThroughAll(): boolean { return this.allThrough; }
  set clickThroughAll(on: boolean) {
    this.allThrough = on;
    this.sendPassThrough(this.passThrough);
  }

  /** She acts for the user in collaboration: the pointer goes through her, as with clickThroughAll. */
  get actingThrough(): boolean { return this.acting; }
  set actingThrough(on: boolean) {
    if (on === this.acting) return;
    this.acting = on;
    this.sendPassThrough(this.passThrough);
  }

  /** Both this link and `c`'s avatar list `capability`. */
  private both(c: Connection, capability: string): boolean {
    return c.lists(capability) && this.companionCapabilities.includes(capability);
  }

  /** The handshaken connection when both sides list each of `capabilities`; null otherwise. */
  private listing(...capabilities: string[]): Connection | null {
    const c = this.conn;
    return c !== null && capabilities.every((x) => this.both(c, x)) ? c : null;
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

  /** The renderer launched as `character` failed before or after its hello, so a switch waiting for its hello ends at once. */
  rendererFailed(character: string, { code, detail }: Failure): void {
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
    socket.on('data', (chunk: Buffer) => this.readable(c, chunk));
    socket.on('drain', () => this.flush(c));
    socket.on('error', (e) => this.close(c, `read: ${e.message}`));
    socket.on('close', () => this.close(c, 'EOF'));
  }

  private readable(c: Connection, chunk: Buffer): void {
    let lines: string[];
    try {
      lines = c.framer.append(chunk);
    } catch (e) {
      return this.close(c, errorText(e));
    }
    for (const line of lines) {
      if (this.conn !== c && this.candidate !== c) return;
      const m = decodeLine(line);
      if (m === null) continue;
      // A message the handler cannot use is dropped, not the link.
      try {
        if (isA2c(m)) this.handle(m, c);
        else this.rejected(m, a2cProblem(m), c);
      } catch (e) {
        this.options.log(`rejected type=${m.type} why=${errorText(e)}`);
      }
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

  private handle(m: A2cMessage, c: Connection): void {
    if (c.hello === null) {
      // The first message must be the hello.
      if (m.type === 'hello') this.handshake(m, c);
      return;
    }
    const o = this.options;
    c.body.message(m);
    switch (m.type) {
      case 'heartbeat': c.watchdog?.heartbeat(m, now()); break;
      case 'stats': c.stats = m; break;
      case 'pipeline': this.lastPipeline = m; break;
      case 'window_frame': c.windowNumber = m.window_number > 0 ? m.window_number : null; break;
      case 'hit_capsules': c.capsulesAt = now(); break;
      case 'drag':
        if (m.phase !== 'move') c.dragging = m.phase === 'begin';
        if (m.phase === 'begin') o.onDragBegin?.();
        if (m.phase === 'end' && m.x !== undefined && m.y !== undefined) o.onDragRelease?.({ x: m.x, y: m.y }, [c.hello.pid, o.pid]);
        break;
      case 'trace': o.onTrace?.(m.events); break;
      case 'behavior_receipt':
        if (TERMINAL_BEHAVIOR_PHASES.includes(m.phase)) c.openBehaviors.delete(m.behavior_id);
        else c.openBehaviors.set(m.behavior_id, m.turn_generation);
        o.onBehaviorReceipt?.(body(m));
        break;
      case 'motion_state': o.onMotionState?.(body(m)); break;
      case 'body_state': o.onBodyState?.(body(m)); break;
      case 'body_action': o.onBodyAction?.(body(m)); break;
      case 'unit_state': o.onUnitState?.(body(m)); break;
      case 'motion_request': o.onMotionRequest?.(body(m)); break;
      case 'placement': c.placement = m; break;
      case 'ack': this.handleAck(m); break;
      case 'captured': case 'captured_looks': case 'motion_overrides': case 'mod_settings': this.handleReply(m); break;
      case 'character_changed': case 'character_change_failed': this.handleCharacterReply(m); break;
      case 'appearance_changed': case 'appearance_change_failed': this.handleAppearanceReply(m); break;
      case 'layers_changed': case 'layers_change_failed': this.handleLayersReply(m); break;
      case 'action_switches': this.handleSwitchReply(m); break;
      case 'actions': this.handleActions(m); break;
      case 'action_played': if (!this.handlePlayed(m)) return; break;
      case 'action_progress': {
        const shown = this.shown;
        if (m.play_id === shown?.playId) {
          this.setProgress({ playId: shown.playId, id: shown.id, t: m.t_s, duration: m.duration_s, paused: m.paused });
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
      // One of the character before a switch is late.
      case 'presentation_state': if (m.character === this.currentCharacter) o.onPresentationState?.(body(m)); break;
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
        o.onSurfaceTrack?.({ kind: 'attach', trackId: m.track_id });
        break;
      case 'drop': o.onDrop?.({ items: m.items, x: m.x, y: m.y, truncated: m.truncated === true }); break;
      case 'reaction': o.onReaction?.(m.trigger); break;
      case 'motion.stroke': o.onMotionStroke?.(m.token, m.clip); break;
      case 'pose_state':
        o.log(`pose_state character=${m.character} id=${m.id} locked=${m.locked}`);
        o.onPoseState?.({ character: m.character, id: m.id, locked: m.locked });
        break;
      case 'camera_gesture': o.onCameraGesture?.({ phase: m.phase, dx: m.dx, dy: m.dy, zoom: m.zoom }); break;
      case 'right_drag':
        // A press the renderer before this one began has no `down` here.
        if (m.phase !== 'down' && !c.rightHeld) break;
        c.rightHeld = m.phase !== 'up';
        o.onRightDrag?.({ phase: m.phase, at: { x: m.x, y: m.y } });
        break;
      case 'moving':
        c.moving = m.moving;
        o.onMoving?.(m.moving);
        break;
    }
    this.emit({ kind: 'message', message: m });
  }

  private handshake(hello: AvatarHello, c: Connection): void {
    // The connected renderer keeps the link until its connection closes.
    if (this.conn) return this.close(c, 'refused: a renderer is connected');
    this.candidate = null;
    this.conn = c;
    c.hello = hello;
    c.watchdog = new Watchdog(now(), this.rendererStartedAt);
    const character = this.currentCharacter = hello.character || this.options.defaultCharacter?.() || null;
    this.write(c, companionHello(this.options.pid, this.options.build, this.companionCapabilities, this.options.onTrace && this.options.traceEpoch?.()));
    if (this.hidden) this.command(c, { v: 1, type: 'set_visible', visible: false });
    else this.options.onAvatarShown?.();
    this.syncLinkTimers();
    this.fpsSettingsChanged();
    this.touchSettingsChanged();
    this.soundOutputChanged();
    if (this.allThrough || this.acting) this.sendPassThrough([]);
    this.options.log(`hello character=${character ?? ''} capabilities=${hello.capabilities.join(',')}`);
    const fallback = helloFallback(hello);
    if (fallback !== null) this.options.log(`hello fallback requested=${fallback.requested} code=${fallback.code} detail=${fallback.detail ?? ''}`);
    this.emit({ kind: 'hello', hello });
    if (character === null) return;
    this.emit({ kind: 'character', event: { kind: 'current', id: character, ...(fallback !== null && { fallback }) } });
    this.reportLooks(hello, character, true);
    // The launch arguments carried the sets of the character asked for, not of the one shown in its place.
    if (fallback === null || !c.lists('mod_settings')) return;
    for (const [appearance, values] of Object.entries(this.options.remembered?.modSettings(character) ?? {})) {
      this.setModSettings(character, appearance, values)
        .catch((e: Error) => this.options.log(`set_mod_settings appearance=${appearance} at hello failed: ${e.message}`));
    }
  }

  /** Her appearance and layer lists, as a hello or `character_changed` reports them. */
  private reportLooks(m: A2c['hello' | 'character_changed'], character: string, atHello: boolean): void {
    const current = this.currentAppearance = m.appearance ?? null, options = this.appearances = m.appearances ?? [];
    this.emit({ kind: 'appearance', event: { kind: 'list', character, current, options, atHello } });
    const layers = this.layers = m.layers ?? [], hidden = this.hiddenLayers = m.hidden_layers ?? [];
    this.emit({ kind: 'layers', event: { kind: 'list', character, layers, hidden, atHello } });
  }

  /** The reply to the open `set_character`, or a `character_changed` after its timeout. */
  private handleCharacterReply(m: A2c['character_changed' | 'character_change_failed']): void {
    const { id } = m, open = this.characterRequest?.id === id, late = !open && this.timedOutCharacter === id;
    const failure = m.type === 'character_change_failed' ? failureOf(m) : null;
    this.options.log(`${m.type} id=${id}${m.type === 'character_changed' && open ? ` ms=${m.ms}` : ''} reason=${failure?.code ?? ''}`
      + `${open ? ` detail=${failure?.detail ?? ''}` : late ? ' came after the timeout' : ' ignored: no open request for it'}`);
    if (!open && !late) return;
    if (open) clearTimeout(this.characterRequest!.timer);
    if (open) this.characterRequest = null;
    this.timedOutCharacter = null;
    if (m.type === 'character_changed') {
      this.currentCharacter = id;
      this.emit({ kind: 'character', event: { kind: open ? 'changed' : 'lateChanged', id } });
      this.reportLooks(m, id, false);
    } else if (open) {
      this.emit({ kind: 'character', event: { kind: 'failed', id, reason: m.reason, ...(failure?.detail !== undefined && { detail: failure.detail }) } });
    }
  }

  private handleAppearanceReply(m: A2c['appearance_changed' | 'appearance_change_failed']): void {
    const { id } = m, reason = m.type === 'appearance_change_failed' ? m.reason : '', open = this.appearanceRequest?.id === id;
    this.options.log(`${m.type} id=${id} reason=${reason}${open ? '' : ' ignored: no open request for it'}`);
    if (!open) return;
    clearTimeout(this.appearanceRequest!.timer);
    this.appearanceRequest = null;
    if (m.type === 'appearance_changed') this.currentAppearance = id;
    this.emit({ kind: 'appearance', event: m.type === 'appearance_changed' ? { kind: 'changed', id } : { kind: 'failed', id, reason } });
  }

  /** A reply is reported whether or not a `set_layers` is open, and ends the open one. */
  private handleLayersReply(m: A2c['layers_changed' | 'layers_change_failed']): void {
    const { hidden } = m;
    clearTimeout(this.layersRequest?.timer);
    this.layersRequest = null;
    this.options.log(`${m.type} hidden=${hidden.join(',')}${m.type === 'layers_change_failed' ? ` reason=${m.reason}` : ''}`);
    if (m.type === 'layers_changed') this.hiddenLayers = hidden;
    this.emit({ kind: 'layers', event: m.type === 'layers_change_failed' ? { kind: 'failed', hidden, reason: m.reason } : { kind: 'changed', hidden } });
  }

  /** One `action_switches` per `set_action_switches`, in order. */
  private handleSwitchReply(m: A2c['action_switches']): void {
    if (this.switchQueue.length === 0) return this.options.log('action_switches without a request');
    const latest = this.latestActions.get(m.character);
    if (m.error === undefined && latest) this.latestActions.set(m.character, { ...latest, switches: m.switches });
    this.switchQueue.shift()?.resolve(body(m));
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
    if (c.moving) this.options.onMoving?.(false);
    if (wasActive) {
      this.latestActions.clear();
      const plays = [...this.sent.values()];
      this.sent.clear();
      this.live = null;
      this.abandoned.clear();
      this.settlePlay();
      for (const p of plays) {
        clearTimeout(p.retry ?? undefined);
        p.waiter?.reject(disconnected());
      }
      for (const w of this.listWaiters) w.reject(disconnected());
      this.listWaiters.clear();
      const requests = [...this.requests.values()];
      this.requests.clear();
      for (const r of requests) {
        clearTimeout(r.timer);
        // stop() closes on quit, where a failure would make the caller restart her.
        if (reason !== 'stop') r.done?.({ ok: false, reason: 'disconnected' }, null);
      }
      for (const w of this.switchQueue.splice(0)) w?.reject(disconnected());
      this.appearances = [];
      this.layers = [];
      this.hiddenLayers = [];
      const character = this.characterRequest, appearance = this.appearanceRequest, layers = this.layersRequest;
      for (const r of [character, appearance, layers]) clearTimeout(r?.timer);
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
    const at = now(), gap = this.lastTickAt === null ? 0 : at - this.lastTickAt, c = this.conn;
    this.lastTickAt = at;
    if (!c?.watchdog) return;
    if (gap > TICK_STALL) {
      c.watchdog.reset(at);
      return this.options.log(`watchdog clock reset after a main-loop stall of ${gap.toFixed(1)} s`);
    }
    const verdict = c.watchdog.check(at, this.hidden);
    if (verdict === null) return;
    if ('log' in verdict) {
      const line = c.lines.pass('stale', 'heartbeat stale 300 ms', Date.now());
      if (line !== null) this.options.log(line);
      return;
    }
    // One kill per connection.
    c.watchdog = null;
    const { pid } = c.hello!;
    this.options.log(`watchdog kill pid=${pid} reason=${verdict.kill}`);
    this.emit({ kind: 'watchdog', pid, reason: verdict.kill });
  }

  /** Lines wait while the socket is backed up; a newer `cursor`, `pointer`, `surfaces`, `window_play` or `surface` of one track
   *  replaces the waiting one, and over MAX_OUTPUT waiting closes the connection. */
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
    if (m.type === 'set_action_switches' || m.type === 'set_motion_overrides') this.options.onMotionSettings?.(m.character);
    return true;
  }

  private flush(c: Connection): void {
    while (c.out.length > 0 && !c.socket.writableNeedDrain && !c.socket.destroyed) {
      const next = c.out.shift()!;
      c.outBytes -= next.bytes;
      c.socket.write(next.line);
    }
  }

  /** Sends `m` with the next `req`. `done` gets her `ack`, or with `reply` the message of that type and `req` after it;
   *  `timeout` after `wait` s, or `disconnected` when the link drops. */
  private command(c: Connection, m: Command, done?: OpenRequest['done'], wait: number = LINK_TIMING.ack, reply?: A2cMessage['type']): boolean {
    const req = c.nextReq++;
    const timer = this.after(wait, () => {
      this.requests.delete(req);
      this.options.log(`timeout type=${m.type} req=${req}`);
      done?.({ ok: false, reason: 'timeout' }, null);
    });
    this.requests.set(req, { type: m.type, reply, acked: false, timer, done });
    return this.write(c, { ...m, req });
  }

  /** command() as a promise of the `reply` message; `refused` makes the failure of the `ack`'s error, `timeout` or `disconnected`. */
  private request<T extends A2cMessage['type']>(c: Connection, m: Command, reply: T, wait: number, refused: (why: string) => Error): Promise<Body<A2c[T]>> {
    return new Promise((resolve, reject) => {
      this.command(c, m, (r, answer) => (r.ok ? resolve(body(answer as A2c[T] & A2cMessage) as Body<A2c[T]>) : reject(refused(r.reason))), wait, reply);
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

  private handleReply(m: A2c['captured' | 'captured_looks' | 'motion_overrides' | 'mod_settings']): void {
    const open = m.req === null ? undefined : this.requests.get(m.req);
    // Her own `mod_settings` report has a null `req`.
    if (m.req === null || open?.reply !== m.type || !open.acked) return this.options.log(`${m.type} req=${m.req} ignored: no acked request for it`);
    this.options.log(`${m.type} req=${m.req}`);
    this.settle(m.req, open, { ok: true }, m);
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
    const connected = this.conn !== null, sampling = connected && this.options.cursor !== undefined && !this.hidden && !this.systemPaused;
    if (connected && this.tickTimer === null) {
      this.lastTickAt = null;
      this.tickTimer = setInterval(() => this.tick(), LINK_TIMING.tick * 1000);
    } else if (!connected) {
      clearInterval(this.tickTimer ?? undefined);
      this.tickTimer = null;
    }
    if (sampling) this.cursorTimer ??= setInterval(() => this.sampleCursor(), CURSOR.sample * 1000);
    else {
      clearInterval(this.cursorTimer ?? undefined);
      this.cursorTimer = null;
    }
  }

  /** `cursor` when it moved, near her or CURSOR.keepalive since the last, `pointer` at most every CURSOR.pointerInterval when
   *  it changed. */
  private sampleCursor(): void {
    const c = this.conn, f = c?.body.frame;
    if (!c || !f) return;
    const t = now(), g = this.options.cursor!(), box = c.body.box, onBody = c.body.hit(g);
    if (c.lists('pointer')) {
      sampleKinematics(c, t, g, box, onBody);
      const last = c.pointerSent, s = t - c.pointerAt >= CURSOR.pointerInterval ? c.kinematics.state(t) : last;
      if (s.hoverMs !== last.hoverMs || s.near !== last.near || s.shake !== last.shake || Math.abs(s.speed - last.speed) >= CURSOR.pointerSpeedStep) {
        c.pointerSent = s;
        c.pointerAt = t;
        this.write(c, { v: 1, type: 'pointer', speed: s.speed, hover_ms: s.hoverMs, near: s.near, shake: s.shake });
      }
    }
    const grow = CURSOR.margin + CURSOR.near;
    const near = box !== null && g.x >= box.x - grow && g.x <= box.x + box.w + grow && g.y >= box.y - grow && g.y <= box.y + box.h + grow;
    const moved = c.lastPoint?.x !== g.x || c.lastPoint.y !== g.y, quiet = t - c.lastCursorAt < CURSOR.keepalive;
    c.lastPoint = g;
    if (!moved && !near && quiet) return;
    // While a button is held the hit only stays on, and a press held since a hit goes past the pass-through rects.
    const last = c.lastCursor, held = this.options.buttonsDown?.() ?? false, heldOnHer = held && last?.hit === true;
    const inRect = (b: Box) => boxContains(b, g);
    const onCapsules = onBody && t - c.capsulesAt <= CURSOR.fresh && !c.above.some(inRect) && (held ? heldOnHer : !c.passThrough.some(inRect));
    const x = g.x - f.x, y = g.y - f.y, inside = x >= 0 && x < f.w && y >= 0 && y < f.h;
    // A drag holds it true, a character switch false.
    const hit = this.characterRequest === null && (c.dragging || c.rightHeld || (!this.clickThroughAll && !this.actingThrough && onCapsules));
    if (quiet && last !== null && last.x === x && last.y === y && last.inside === inside && last.hit === hit) return;
    c.lastCursor = { x, y, inside, hit };
    c.lastCursorAt = t;
    this.write(c, { v: 1, type: 'cursor', ...c.lastCursor });
  }

  /** The pass-through rects of setHitExclusions. */
  get passThrough(): Box[] { return this.conn?.passThrough ?? []; }

  /** The rects over which `cursor.hit` is false from the next sample, in global points: `above` of the attached track's latest
   *  `surface` and the current pass-through ones. For this connection; false without one. */
  setHitExclusions(rects: { above: Box[]; passThrough: Box[] }): boolean {
    if (this.conn === null) return false;
    this.conn.above = rects.above;
    this.conn.passThrough = rects.passThrough;
    return true;
  }

  /** Sends to the handshaken avatar; false without one. */
  send(m: C2aMessage): boolean {
    return this.conn !== null && this.write(this.conn, m);
  }

  /** send() when both sides list `capability`; false otherwise. */
  private sendListed(capability: string, m: C2aMessage): boolean {
    return this.listing(capability) !== null && this.send(m);
  }

  /** False when no avatar has completed the handshake, so the caller stops it by signal. */
  sendQuit(reason: string): boolean {
    return this.send({ v: 1, type: 'quit', reason });
  }

  /** `turnGeneration` goes on the line only when she lists `turn_generation`. */
  stopSpeech(turnGeneration?: number): boolean {
    return this.send({ v: 1, type: 'stop_speech', reason: 'barge_in',
      ...(turnGeneration !== undefined && this.conn?.lists('turn_generation') && { turn_generation: turnGeneration }) });
  }

  /** Kept for the next connection; false when not sent. */
  setVisible(visible: boolean, send = true): boolean {
    this.hidden = !visible;
    this.syncLinkTimers();
    if (!send || this.conn === null) return false;
    this.command(this.conn, { v: 1, type: 'set_visible', visible }, (r) => { if (visible && r.ok) this.options.onAvatarShown?.(); });
    this.fpsSettingsChanged();
    return true;
  }

  /** The anchor (`x` and `y` together), the scale and/or `ground`, points from the bottom of the visible frame up to her
   *  floor's front line; false for an avatar that does not list `placement`. */
  sendSetPlacement(p: { x?: number; y?: number; scale?: number; ground?: number }, onResult?: (r: CommandResult) => void): boolean {
    const c = this.conn;
    return c !== null && c.lists('placement') && this.command(c, { v: 1, type: 'set_placement', ...p }, onResult);
  }

  /** Waits while the avatar restarts for her hello, at most LINK_TIMING.relink seconds. */
  private linked(): Promise<void> {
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
    if (m.error === undefined) this.latestActions.set(m.character, m);
    for (const w of this.listWaiters) {
      if (w.character !== m.character) continue;
      if (m.error === 'not_ready') w.notReady = true;
      else if (m.error === undefined) w.resolve(m);
      else w.reject(new ActionFailure('failed', m.error === 'too_large' ? i18n.t('appMain:link.listTooLong') : i18n.t('appMain:link.notSaved')));
    }
    // The user's stored table goes out once when her list differs from it.
    const stored = m.error === undefined ? this.options.remembered?.switches(m.character) : null;
    if (stored && !sameTable(stored, m.switches) && this.send({ v: 1, type: 'set_action_switches', character: m.character, switches: stored })) {
      this.switchQueue.push(null);
    }
  }

  /** False while a setlist play's `busy` answer is held back: it comes once the play is given up. */
  private handlePlayed(m: A2c['action_played']): boolean {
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

  private setProgress(progress: ActionProgress | null): void {
    this.actionProgress = progress;
    this.emit({ kind: 'actionProgress', progress });
  }

  /** The action of the play shown; null when none is. */
  get playingAction(): string | null { return this.shown?.id ?? null; }

  /** Each play sent and not answered yet, and the one she plays; `stopAction(playId)` ends any of them. */
  get livePlays(): { playId: string; id: string }[] {
    const sent = [...this.sent.values()].map((p) => ({ playId: p.message.play_id, id: p.message.id }));
    return this.live === null ? sent : [this.live, ...sent];
  }

  /** The newest play sent until her answer to it, else the one she plays. */
  private get shown(): { playId: string; id: string } | null {
    const p = this.newest;
    return p === undefined ? this.live : { playId: p.message.play_id, id: p.message.id };
  }

  private get newest(): SentPlay | undefined { return [...this.sent.values()].at(-1); }

  /** Pauses, resumes or seeks to `at` seconds the play shown; resolves on her `ack` ok. */
  controlAction(op: TransportOp, at?: number): Promise<void> {
    const c = this.listing('action_transport'), shown = this.shown;
    if (c === null) return Promise.reject(unsupported());
    if (shown === null) return Promise.reject(new ActionFailure('not_playing', i18n.t('appMain:link.notPlaying')));
    return new Promise((resolve, reject) => {
      this.command(c, { v: 1, type: 'control_action', play_id: shown.playId, op, ...(op === 'seek' && { at_s: at }) }, (r) => {
        if (r.ok) return resolve();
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
  async playAction(character: string, id: string, speed: ActionSpeed, loop: boolean): Promise<void> {
    await this.linked();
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
   *  null when nothing was sent. Only the answer after the `busy` ones comes as a message. */
  playListed(character: string, id: string, speed: ActionSpeed, loop: boolean): string | null {
    return this.sendPlay(character, id, speed, loop, null)?.message.play_id ?? null;
  }

  /** A user `play_action`, after agentd gives her body up; the plays waiting out `busy` are given up first. Null when not sent. */
  private sendPlay(character: string, id: string, speed: ActionSpeed, loop: boolean, waiter: SentPlay['waiter']): SentPlay | null {
    if (!this.capabilities.includes('actions') || (loop && !this.capabilities.includes('action_loop'))) return null;
    for (const p of [...this.sent.values()]) if (p.busy !== null) this.giveUp(p, rejected('busy'));
    const message: C2a['play_action'] = { v: 1, type: 'play_action', play_id: `e-${process.pid}-${Date.now().toString(36)}-${++this.playCounter}`,
      character, id, speed, ...(loop && { loop }) };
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
    clearTimeout(play.retry ?? undefined);
    if (play.busy === null) this.abandoned.add(play.message.play_id);
    else if (play.waiter === null) this.emit({ kind: 'message', message: play.busy });
    play.waiter?.reject(failure);
  }

  /** After `sent` or `live` changed: a progress of a play no longer shown goes, and agentd has her body back once no play
   *  is shown. */
  private settlePlay(): void {
    const shown = this.shown;
    if (this.actionProgress !== null && this.actionProgress.playId !== shown?.playId) this.setProgress(null);
    if (shown !== null || !this.holding) return;
    this.holding = false;
    this.options.onUserPlay?.(false);
  }

  private after(seconds: number, fn: () => void): ReturnType<typeof setTimeout> {
    return setTimeout(fn, seconds * 1000 * (this.options.timeScale ?? 1));
  }

  /** Asks her to switch, with the character's remembered look; the reply or the LINK_TIMING.character timeout comes as a `character` event. */
  sendSetCharacter(id: string, appearance: string | null): boolean {
    const c = this.conn;
    if (c === null) return false;
    const m: C2a['set_character'] = { v: 1, type: 'set_character', id };
    if (appearance !== null) m.appearance = appearance;
    const hidden = c.lists('layers') ? this.options.remembered?.hiddenLayers(id) : null;
    if (hidden) m.hidden_layers = hidden;
    // Every remembered appearance of the new character, left out when the line would not fit.
    const mods = c.lists('mod_settings') ? this.options.remembered?.modSettings(id) ?? {} : {};
    if (Object.keys(mods).length > 0) {
      m.mod_settings = mods;
      if (Buffer.byteLength(JSON.stringify(m)) >= MAX_LINE) {
        this.options.log(`set_character id=${id} mod_settings left out: over ${MAX_LINE} bytes`);
        delete m.mod_settings;
      }
    }
    clearTimeout(this.characterRequest?.timer);
    this.characterRequest = { id, timer: this.after(LINK_TIMING.character, () => {
      this.characterRequest = null;
      this.timedOutCharacter = id;
      this.options.log(`set_character id=${id} timed out`);
      this.emit({ kind: 'character', event: { kind: 'failed', id, reason: 'switch_timeout' } });
    }) };
    return this.write(c, m);
  }

  /** The reply or the LINK_TIMING.appearance timeout comes as an `appearance` event. */
  sendSetAppearance(id: string): boolean {
    if (this.conn === null) return false;
    clearTimeout(this.appearanceRequest?.timer);
    this.appearanceRequest = { id, timer: this.after(LINK_TIMING.appearance, () => {
      this.appearanceRequest = null;
      this.options.log(`set_appearance id=${id} timed out`);
      this.emit({ kind: 'appearance', event: { kind: 'failed', id, reason: 'timeout' } });
    }) };
    return this.send({ v: 1, type: 'set_appearance', id });
  }

  /** The whole hidden set, when she lists `layers`; the reply or the LINK_TIMING.appearance timeout comes as a `layers` event. */
  sendSetLayers(hidden: string[]): boolean {
    if (!this.conn?.lists('layers')) return false;
    clearTimeout(this.layersRequest?.timer);
    this.layersRequest = { hidden, timer: this.after(LINK_TIMING.appearance, () => {
      this.layersRequest = null;
      this.options.log(`set_layers hidden=${hidden.join(',')} timed out`);
      this.emit({ kind: 'layers', event: { kind: 'failed', hidden, reason: 'timeout' } });
    }) };
    return this.send({ v: 1, type: 'set_layers', hidden });
  }

  /** Sends the character's whole table and returns her `action_switches`, at most LINK_TIMING.reply later. */
  async saveSwitches(character: string, switches: Record<string, boolean>): Promise<SwitchReply> {
    if (!this.capabilities.includes('actions') || !this.send({ v: 1, type: 'set_action_switches', character, switches })) throw unsupported();
    return new Promise((resolve, reject) => {
      const w = { resolve: (r: SwitchReply) => { clearTimeout(timer); resolve(r); }, reject: (e: Error) => { clearTimeout(timer); reject(e); } };
      const timer = this.after(LINK_TIMING.reply, () => {
        // A reply that comes late still takes this place in the queue.
        this.switchQueue[this.switchQueue.indexOf(w)] = null;
        reject(timedOut());
      });
      this.switchQueue.push(w);
    });
  }

  /** One appearance's whole set; resolves with what she draws of it. */
  async setModSettings(character: string, appearance: string, values: ModValues): Promise<ModReceipt> {
    const c = this.conn;
    if (!c?.lists('mod_settings')) throw new ActionFailure('failed', i18n.t('appMain:link.modUnsupported'));
    const m = await this.request(c, { v: 1, type: 'set_mod_settings', character, appearance, values }, 'mod_settings', LINK_TIMING.ack,
      (why) => refusal(why, i18n.t('appMain:link.modBusy'), i18n.t('appMain:link.modRefused')));
    return { ...m, adjusted: m.adjusted ?? [] };
  }

  /** Stops the play shown, or `playId` when it is a play sent or the one she plays; does nothing otherwise. Plays sent and
   *  not started yet, every one when no `playId` is given, are given up instead; the one she plays then stays shown. */
  stopAction(playId?: string): void {
    const plays = [...this.sent.values()].filter((p) => playId === undefined || p.message.play_id === playId);
    const live = this.live !== null && (playId === undefined ? plays.length === 0 : playId === this.live.playId) ? this.live : null;
    // A play waiting out `busy` is not on the line; one that is needs a stop if it starts.
    if ((live !== null || plays.some((p) => p.busy === null)) && !this.capabilities.includes('action_loop')) throw unsupported();
    for (const p of plays) this.giveUp(p, new ActionFailure('stopped', i18n.t('appMain:collaboration.interrupted')));
    this.settlePlay();
    if (live === null || live.stopping) return;
    if (!this.send({ v: 1, type: 'stop_action', play_id: live.playId })) throw unsupported();
    live.stopping = true;
  }

  sendSurfaces(seq: number, windows: SurfaceWindow[]): boolean {
    return this.sendListed('surfaces', { v: 1, type: 'surfaces', seq, windows });
  }

  /** `above` needs `layering`. */
  sendSurface(s: SurfaceUpdate): boolean {
    return this.sendListed('window' in s && s.window.above !== undefined ? 'layering' : 'surfaces', { v: 1, type: 'surface', ...s });
  }

  /** The covering window, or null when she is no longer covered. */
  sendCovered(w: { window_id: number; generation: number; frame: Box } | null): boolean {
    return this.sendListed('opacity', { v: 1, type: 'covered', ...(w ?? { window_id: null }) });
  }

  sendWindowPlay(pose: WindowPose): boolean {
    return this.sendListed('window_play', { v: 1, type: 'window_play', ...pose });
  }

  /** All current rects in global points, `[]` to clear; every screen while she takes no clicks. */
  sendPassThrough(rects: Box[]): boolean {
    if (this.conn) this.conn.passThrough = rects;
    return this.sendListed('pass_through', { v: 1, type: 'pass_through', rects: this.allThrough || this.acting ? EVERYWHERE : rects });
  }

  /** `open` before a panel shows beside her, `close` with the same token as it goes. */
  sendPresent(token: string, side: C2a['present']['side'], phase: C2a['present']['phase']): boolean {
    return this.send({ v: 1, type: 'present', token, side, phase });
  }

  sendLivePose(pose: LivePosePayload): boolean {
    return this.sendListed('live_pose', { v: 1, type: 'live_pose', ...pose });
  }

  /** `soundOutput()` changed; sent to a renderer that lists `audio_output`, as at each hello. */
  soundOutputChanged(): void {
    const device = this.options.soundOutput?.();
    if (device !== undefined && this.conn?.lists('audio_output')) this.send({ v: 1, type: 'set_audio_output', device });
  }

  /** `touchSettings()` changed; sent again when both sides list `touch`, as at each hello. */
  touchSettingsChanged(): void {
    const s = this.options.touchSettings;
    if (s) this.sendListed('touch', { v: 1, type: 'touch_settings', ...s() });
  }

  /** The groups in `payload`, without the fields of a capability she does not list and `yaw` within [-90, 90] without
   *  `camera_free`; false when no camera field is left. */
  sendSetRender(payload: Record<string, unknown>, onResult?: (r: CommandResult) => void): boolean {
    const c = this.listing('render_live');
    if (c === null) return false;
    // The payload's groups come from settings (camera-model.ts), which build them untyped.
    const m = { ...payload, v: 1, type: 'set_render' } as Omit<C2a['set_render'], 'req'>;
    if (m.camera !== undefined) {
      const camera = { ...m.camera };
      const drop = (capability: string, ...keys: (keyof typeof camera)[]) => { if (!this.both(c, capability)) for (const key of keys) delete camera[key]; };
      if (!this.both(c, 'camera_free') && typeof camera.yaw === 'number') camera.yaw = Math.min(Math.max(camera.yaw, -90), 90);
      drop('camera_free', 'zoom', 'sway', 'closeup', 'live');
      drop('camera_track', 'track');
      drop('camera_bust', 'framing');
      drop('camera_lens', 'distance', 'fov', 'head', 'size', 'rise', 'cover', 'edge');
      if (Object.keys(camera).length === 0) return false;
      m.camera = camera;
      // A live sample still waiting would land after this camera; its timer finds nothing and sends nothing.
      c.cameraLivePending = null;
    }
    if (!this.both(c, 'photo')) delete m.photo;
    return this.command(c, m, onResult);
  }

  /** A sample of a gesture in progress, without `req`; samples within LINK_TIMING.cameraLive of the last one sent merge into
   *  the newest, which goes out then. `zoom` is 全身's; `lens`, 半身's camera and box, only when both list `camera_lens`. */
  sendCameraLive(yaw: number, pitch: number, zoom?: number, lens?: { distance: number; fov: number; head?: number; size?: number; rise?: number; cover?: boolean }): boolean {
    const c = this.listing('render_live', 'camera_free');
    if (c === null) return false;
    const camera = { yaw, pitch, ...(zoom !== undefined && { zoom }), live: true, ...(lens !== undefined && this.both(c, 'camera_lens') && lens) };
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

  /** Asks for, or ends, the conversation close-up. */
  sendCloseup(on: boolean): boolean {
    const c = this.listing('render_live', 'camera_free');
    return c !== null && this.command(c, { v: 1, type: 'set_render', camera: { closeup: on } });
  }

  /** `id` null goes back to automatic. */
  sendSetPose(id: string | null, lock: boolean, onResult?: (r: CommandResult) => void): boolean {
    const c = this.listing('poses');
    return c !== null && this.currentCharacter !== null
      && this.command(c, { v: 1, type: 'set_pose', character: this.currentCharacter, id, lock }, onResult);
  }

  /** Opens the room package at the absolute directory `open` with her at `station`, or closes the open room; the `ack` of an
   *  open carries her seat. */
  sendRoom(r: { open: string; station: string; stage: 'band' } | { close: true },
    onResult?: (r: CommandResult, ack: A2c['ack'] | null) => void): boolean {
    const c = this.listing('room_switch');
    return c !== null && this.command(c, { v: 1, type: 'room', ...r }, onResult as OpenRequest['done'], LINK_TIMING.room);
  }

  /** The answer comes as onPresentationState. */
  sendSetPresentation(req: number, character: string, input: Omit<C2a['set_presentation'], 'v' | 'type' | 'req' | 'character'>): boolean {
    return this.sendListed('presentation', { ...input, v: 1, type: 'set_presentation', req, character });
  }

  /** `character`'s whole set; resolves with what she took of it. */
  async setMotionOverrides(character: string, { chains, pools, blend_in }: MotionOverrides): Promise<MotionOverridesReceipt> {
    const c = this.listing('motion_overrides');
    if (!c?.lists('actions')) throw new ActionFailure('failed', i18n.t('appMain:shared.motionsUnsupported'));
    const m = { v: 1, type: 'set_motion_overrides', character, chains, pools, blend_in } as const;
    if (Buffer.byteLength(JSON.stringify({ ...m, req: c.nextReq })) >= MAX_LINE) {
      this.options.log(`set_motion_overrides character=${character} not sent: over ${MAX_LINE} bytes`);
      throw new ActionFailure('failed', i18n.t('appMain:link.overridesTooLarge'));
    }
    const receipt = await this.request(c, m, 'motion_overrides', LINK_TIMING.ack,
      (why) => refusal(why, i18n.t('appMain:link.overridesBusy'), i18n.t('appMain:link.overridesRefused')));
    return { ...receipt, truncated: receipt.truncated === true };
  }

  /** The chain from `start` once; `action_played` with `chain` follows an ok `ack`. */
  playChain(playId: string, character: string, start: string, speed?: ActionSpeed, onResult?: (r: CommandResult) => void): boolean {
    const c = this.listing('play_chain');
    return c !== null && c.lists('actions') && this.command(c, { v: 1, type: 'play_chain', play_id: playId, character, start, speed }, onResult);
  }

  /** Her `captured` file name and pixel size. Fails with code `unsupported`, `busy`, `failed` or `timeout`. */
  async capture(): Promise<{ file: string; width: number; height: number }> {
    const c = this.listing('capture');
    if (c === null) throw captureFailure('unsupported');
    const { file, width, height } = await this.request(c, { v: 1, type: 'capture', background: 'transparent' }, 'captured', LINK_TIMING.capture, captureFailure);
    return { file, width, height };
  }

  /** The ids of the looks written. Fails as capture() does. */
  async captureLooks(r: LooksRequest): Promise<string[]> {
    const c = this.listing('capture_looks');
    if (c === null) throw captureFailure('unsupported');
    return (await this.request(c, { v: 1, type: 'capture_looks', ...r }, 'captured_looks', LINK_TIMING.looks, captureFailure)).written;
  }
}
