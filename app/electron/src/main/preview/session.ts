// The character page's live preview from the desktop renderer over its rendezvous, Mach on macOS and a named pipe on Windows:
// one connection while the window lives and the preview was on screen within `releaseAfter`, `pause` while it is not on screen and
// `resume` after, `ack` once the GPU is through with a frame, frames of an older `load_id` dropped (and acked).
import { BridgeFailure } from '../../common/bridge.ts';
import { detailOf, type Failure, failureOf } from '../../common/c3.ts';

/** A frame's `surface` as the transport (native/mac/preview.m, pipe.ts) hands it over. */
export interface PreviewSurface {
  /** Eight bytes, for `sharedTexture.importSharedTexture`: this process's IOSurfaceRef on macOS, its NT handle on Windows. */
  handle: Buffer;
  width: number;
  height: number;
  pixelFormat: number;
  bytesPerRow: number;
  id: number;
}

/** The addon's client end of the service; a connection that fails or ends reports `{"event":"disconnected"}`, with a `reason`
 *  for the page when the service is there but cannot serve this process. */
export interface PreviewTransport<S> {
  start(service: string, onMessage: (json: string, surface: S | null, sequence: number) => void): void;
  send(json: string): boolean;
  stop(): void;
}

/** Where frames are drawn. */
export interface PreviewPresenter<S> {
  /** The preview is placed and on screen. */
  readonly active: boolean;
  /** Drops the drawn frame: a load that builds anew draws nothing for seconds. */
  clear(): void;
  /** Draws `surface`; `done(drawn)` once the GPU is through with it, false when it was not drawn. */
  present(surface: S, done: (drawn: boolean) => void): void;
}

export interface PreviewSelection {
  /** The character's package file, an absolute path. */
  package: string;
  /** Its overlay directory; null for none. */
  overlay: string | null;
  character: string;
  clip: string | null;
  /** A generated clip's meta and keys files, played in place of `clip`; `take` tells one play of them from the next. */
  generated?: { meta: string; keys: string; take: number };
  /** An emotion pose (`character.expressions`) held on her face; null for none. */
  expression: string | null;
  rate: number;
  appearance: string | null;
  /** The page's selection revision: the same action again with a new one plays again. */
  request: number;
  modSettings: Record<string, Record<string, number>> | null;
  loop: boolean;
  /** The desktop's lookArguments (renderer/supervisor.ts); absent keeps the service's own. */
  renderArgs?: string[];
  /** Output pixels [w, h] (previewOutput); absent keeps the service's 480×576. */
  output?: [number, number];
  /** Layer ids the desktop hides; absent shows every layer. */
  hiddenLayers?: string[];
  /** Plays `action`'s tracks (its camera and music) as the stage; set only with `action`. */
  stage?: true;
  action?: string;
  /** Draws her in the room package `dir` at `station` (absent: its default) through `camera` (absent: the station's first). */
  room?: PreviewRoom;
}

export interface PreviewRoom { dir: string; station?: string; camera?: string }

/** The page's transport over a stage load. */
export type StageControl = { op: 'pause' } | { op: 'resume' } | { op: 'seek'; at: number };

/** Preview `station` over a room load: she goes to `station` under the cover, or the camera moves within it; `skip` cuts. */
export interface StationRequest { station: string; camera?: string; skip?: boolean }

/** A stage load's `position`: `t` seconds of `duration` into its clip; `action` the dance it plays. */
export interface StagePosition { t: number; duration: number; playing: boolean; action: string }

/** Preview `view`: `turn` degrees on her camera yaw, `tilt` degrees on its pitch (±80), `zoom` the share 0.1–2 of the fitted
 *  frame shown, `pan` the shown centre's offset from the fit's in fitted-frame sizes (y down), `frame` where the fit sits in the
 *  output as x, y, w, h shares of it (y down). */
export interface CameraView {
  turn: number;
  tilt: number;
  zoom: number;
  pan: [number, number];
  frame: [number, number, number, number];
}

const DEFAULT_VIEW: CameraView = { turn: 0, tilt: 0, zoom: 1, pan: [0, 0], frame: [0, 0, 1, 1] };

const OUTPUT_HEIGHTS = [576, 864, 1152, 1440, 1728];
const OUTPUT_MAX = 4096;
/** A room preview's 16:9 heights; the last is the room's pixel budget (RoomMode.pixelBudget). */
const ROOM_HEIGHTS = [720, 1080, 1440];

/** A room preview's 16:9 output: the least of ROOM_HEIGHTS that covers `rect` × `scale` both ways, else the last. */
export function roomOutput(rect: { w: number; h: number }, scale: number): [number, number] {
  const need = Math.max(rect.h * scale, (rect.w * scale * 9) / 16);
  const height = ROOM_HEIGHTS.find((h) => h >= need) ?? ROOM_HEIGHTS.at(-1)!;
  return [(height * 16) / 9, height];
}

/** `rect` (CSS px) × `scale` (device px per CSS px), rounded up to a height of OUTPUT_HEIGHTS, the width from the rect's aspect
 *  to a multiple of 16 within 240–4096: a small resize keeps the output, so the service does not reload. Past 4096 wide the height
 *  comes down to keep the aspect. */
export function previewOutput(rect: { w: number; h: number }, scale: number): [number, number] {
  const height = OUTPUT_HEIGHTS.find((h) => h >= rect.h * scale) ?? OUTPUT_HEIGHTS.at(-1)!;
  const width = Math.max(240, Math.ceil((height * rect.w) / rect.h / 16) * 16);
  if (width <= OUTPUT_MAX) return [width, height];
  return [OUTPUT_MAX, Math.max(240, Math.floor((OUTPUT_MAX * rect.h) / rect.w / 16) * 16)];
}

/** The preview could not play: `code` from protocol/errors/errors.json, `detail` the original text, as the page gets them. */
export class PreviewFailure extends BridgeFailure {
  constructor(code: string, detail = '') {
    super(code, detail);
  }
}

export interface SessionOptions<S> {
  transport: PreviewTransport<S>;
  /** `<bundle id>.preview`. */
  service: string;
  presenter: PreviewPresenter<S>;
  log(line: string): void;
  /** ms to wait for a load's first frame. */
  firstFrameTimeout?: number;
  /** ms off screen before the connection ends, so the service process exits and frees its GPU memory. */
  releaseAfter?: number;
  /** The service went away under a preview on screen: ask for the page's last show again, so it loads with the settings as they are now. */
  reload?(): void;
  /** ms after the service went away before `reload`, and between tries while it is not back. */
  reconnectAfter?: number;
  /** A load that builds anew: its share done (the service's `progress`, 0.95 at `loaded`); null once it is drawn, fails or is replaced. */
  progress?(fraction: number | null): void;
  /** The current stage load's position while on screen; null once there is none (another load, hidden, failed, gone). */
  position?(p: StagePosition | null): void;
}

type Phase = { kind: 'idle' | 'loading' | 'live' } | { kind: 'failed'; failure: Failure };

const NOT_SENT: Failure = { code: 'preview_disconnected', detail: 'request not sent: too large or the connection is gone' };
/** Tries to bring the preview back after the service went away, about as long as a renderer restart takes. */
const MAX_RELOADS = 20;
const CODE = /^[a-z][a-z0-9_]*$/;

/** The failure of an `error` or `disconnected` event: a `reason` that is a code with its `detail`, else `generic` with the reason as
 *  its detail. */
function eventFailure(m: Record<string, unknown>, generic: Failure): Failure {
  const f = failureOf(m);
  if (f === null) return generic;
  return CODE.test(f.code) ? f : { code: generic.code, detail: detailOf(f.code) ?? generic.detail ?? f.code };
}

/** Another station of the same room is no new selection: `station` moves her there. */
const selectionKey = (s: PreviewSelection) => JSON.stringify(s.room ? { ...s, room: s.room.dir } : s);
const sameSelection = (a: PreviewSelection, b: PreviewSelection | null) => b !== null && selectionKey(a) === selectionKey(b);
/** The same playback asked for again: only her look, render arguments or output differ. */
const samePlayback = (a: PreviewSelection, b: PreviewSelection) =>
  a.character === b.character && a.clip === b.clip && a.generated?.take === b.generated?.take && a.loop === b.loop && a.request === b.request;

export class PreviewSession<S> {
  private readonly options: SessionOptions<S>;
  private selection: PreviewSelection | null = null;
  private phase: Phase = { kind: 'idle' };
  /** Callers waiting for the first frame of load `load`. */
  private waiters: { load: number; resolve(): void; reject(e: Error): void }[] = [];
  /** The selection's clip has drawn (or a sequence replaced it): a rebuild of the same playback does not play it again. */
  private played = false;
  private sequenced = false;
  private connected = false;
  private connectionID = 0;
  private servicePaused = false;
  private loadID = 0;
  private timeout: ReturnType<typeof setTimeout> | null = null;
  private releaseTimer: ReturnType<typeof setTimeout> | null = null;
  private ackTimer: ReturnType<typeof setTimeout> | null = null;
  private reloadTimer: ReturnType<typeof setTimeout> | null = null;
  /** Reloads asked since the last drawn frame. */
  private reloads = 0;
  private readonly pendingAcks = new Set<number>();
  private recoveredAcks = false;
  private loadStarted = 0;
  private framesReported = 0;
  /** When the last `stats` line went to the log (performance.now ms). */
  private statsLoggedAt = 0;
  /** The current load's last reported share; null when it reported none. */
  private progressed: number | null = null;
  /** The last `view` asked for; null before one. */
  private lastView: CameraView | null = null;
  /** A stage load stands paused until the page resumes it. */
  private held = false;
  /** The presenter's `active` as of the last syncPlayback. */
  private onScreen = false;
  /** The stage load's last reported `t`. */
  private stageAt = 0;
  /** The last position reported was not null. */
  private positioned = false;
  /** Room packages the service could not load (a broken package, a station it lacks): their loads go without the room. */
  private readonly roomRefused = new Set<string>();
  /** The room the current load asked for; null without one. */
  private roomSent: string | null = null;
  /** Callers of `station`, answered in order by the service's `station` or station `error`. */
  private stations: { resolve(): void; reject(e: Error): void }[] = [];

  constructor(options: SessionOptions<S>) {
    this.options = options;
  }

  /** Plays `value`; resolves once a frame of it is drawn, rejects when the service reports an error or goes away. */
  load(value: PreviewSelection): Promise<void> {
    const changed = !sameSelection(value, this.selection);
    if (changed) this.recoveredAcks = false;
    if (!this.connected || changed) {
      // The service keeps a view across loads and connections (a reload can reuse it), so a new connection sets this session's
      // first; a service that starts with it applies it to the actor its load builds.
      if (this.connect()) this.send({ op: 'view', ...(this.lastView ?? DEFAULT_VIEW) });
      // The service cannot keep a playhead across a load: a rebuild of a clip that has played draws her idle, a loop loops on,
      // a stage stands at its start again.
      const idle = !value.stage && this.selection !== null && this.played && samePlayback(value, this.selection) && (this.sequenced || !value.loop);
      this.played = idle;
      this.sequenced = idle && this.sequenced;
      this.selection = value;
      this.phase = { kind: 'loading' };
      const expected = this.nextLoad();
      const message: Record<string, unknown> = { op: 'load', package: value.package, overlay: value.overlay, character: value.character,
        rate: value.rate, load_id: expected };
      if (value.clip !== null && !idle) message.clip = value.clip;
      if (value.generated !== undefined && !idle) message.generated = { meta: value.generated.meta, keys: value.generated.keys };
      if (value.expression !== null) message.expression = value.expression;
      if (value.appearance !== null) message.appearance = value.appearance;
      if (value.modSettings !== null) message.mod_settings = value.modSettings;
      if (value.loop && !idle) message.loop = true;
      if (value.renderArgs !== undefined) message.render_args = value.renderArgs;
      if (value.output !== undefined) message.output = value.output;
      if (value.hiddenLayers !== undefined) message.hidden_layers = value.hiddenLayers;
      if (value.stage) {
        message.stage = true;
        message.action = value.action;
      }
      const room = value.room !== undefined && !this.roomRefused.has(value.room.dir) ? value.room : undefined;
      this.roomSent = room?.dir ?? null;
      if (room !== undefined) {
        message.room = { dir: room.dir, ...(room.station !== undefined && { station: room.station }),
          ...(room.camera !== undefined && { camera: room.camera }) };
      }
      if (!this.send(message)) {
        this.fail(NOT_SENT);
        return this.settled();
      }
      // A load starts the service playing; a stage stands at its first frame, silent, until the page resumes it.
      this.held = value.stage === true;
      this.servicePaused = this.held;
      if (this.held) {
        this.stageAt = 0;
        this.onScreen = this.options.presenter.active;
        this.send({ op: 'pause' });
        this.send({ op: 'seek', at: 0 });
      }
      this.syncPlayback();
      this.awaitFirstFrame(expected);
    }
    return this.settled();
  }

  /** Preview `sequence` on top of the drawn load. */
  async sequence(clips: string[], blendSeconds: number[]): Promise<void> {
    if (!this.connected || this.selection === null || this.phase.kind !== 'live') throw new PreviewFailure('preview_disconnected', 'no drawn load to sequence on');
    this.phase = { kind: 'loading' };
    this.played = true;
    this.sequenced = true;
    const expected = this.nextLoad();
    if (!this.send({ op: 'sequence', clips, blend_s: blendSeconds, load_id: expected })) {
      this.fail(NOT_SENT);
      return this.settled();
    }
    // A sequence starts the service playing.
    this.servicePaused = false;
    this.syncPlayback();
    this.awaitFirstFrame(expected);
    return this.settled();
  }

  /** Preview `view`; kept for a new connection. */
  view(v: CameraView): void {
    this.lastView = v;
    if (this.connected) this.send({ op: 'view', ...v });
  }

  /** The room the current selection draws her in; null without one or when the service would not load it. */
  get room(): PreviewRoom | null {
    const room = this.selection?.room;
    return room !== undefined && this.roomSent === room.dir ? room : null;
  }

  /** Preview `station` over the room load; resolves once the service takes it, rejects with its error (`unknown_station …`). */
  station(r: StationRequest): Promise<void> {
    const room = this.room;
    if (!this.connected || room === null) return Promise.reject(new PreviewFailure('unavailable', 'no room preview'));
    if (!this.send({ op: 'station', station: r.station, ...(r.camera !== undefined && { camera: r.camera }), ...(r.skip && { skip: true }) })) {
      return Promise.reject(new PreviewFailure(NOT_SENT.code, NOT_SENT.detail));
    }
    const selection = this.selection!;
    return new Promise((resolve, reject) => this.stations.push({ reject, resolve: () => {
      // A later load of this selection, after a reconnect, opens where she is now.
      selection.room = { dir: room.dir, station: r.station, ...(r.camera !== undefined && { camera: r.camera }) };
      resolve();
    } }));
  }

  private endStations(failure: Failure): void {
    const ended = this.stations;
    this.stations = [];
    for (const s of ended) s.reject(new PreviewFailure(failure.code, failure.detail));
  }

  /** The presenter's `active` changed: `pause` or `resume` to match it. */
  syncPlayback(): void {
    const active = this.options.presenter.active;
    if (active || !this.connected) {
      if (this.releaseTimer !== null) clearTimeout(this.releaseTimer);
      this.releaseTimer = null;
    } else this.releaseTimer ??= setTimeout(() => this.release(), this.options.releaseAfter ?? 20_000);
    if (!active) this.endPosition();
    const appeared = active && !this.onScreen;
    this.onScreen = active;
    if (!this.connected || this.selection === null) return;
    const paused = !active || this.held;
    if (this.servicePaused === paused) {
      // A hide cleared the canvas: a held stage draws its frame again.
      if (appeared && this.held) this.send({ op: 'seek', at: this.stageAt });
      return;
    }
    this.servicePaused = paused;
    this.send({ op: paused ? 'pause' : 'resume' });
    if (!paused && this.phase.kind === 'loading') this.awaitFirstFrame(this.loadID);
  }

  /** The page's pause, resume or seek of a stage load; nothing without one. */
  control(c: StageControl): void {
    if (!this.connected || this.selection?.stage !== true) return;
    if (c.op === 'seek') {
      this.send({ op: 'seek', at: c.at });
      return;
    }
    // Sent even when it seems to change nothing: a stage played to its end stands, and `resume` plays it again from 0.
    this.held = c.op === 'pause';
    this.servicePaused = this.held;
    this.send({ op: c.op });
    this.syncPlayback();
  }

  /** The window is gone: ends the connection; nothing of it is handled after. */
  disconnect(): void {
    if (this.reloadTimer !== null) clearTimeout(this.reloadTimer);
    this.reloadTimer = null;
    this.endConnection();
    this.fail({ code: 'preview_disconnected', detail: 'the window closed' });
  }

  /** Off screen for `releaseAfter`: ends the connection but keeps the selection, so the next load of it does not replay a drawn one-shot. */
  private release(): void {
    this.options.log(`character preview load_id=${this.loadID} released: off screen for ${(this.options.releaseAfter ?? 20_000) / 1000} s`);
    this.endConnection();
    if (this.timeout !== null) clearTimeout(this.timeout);
    this.timeout = null;
    this.endProgress();
    this.endPosition();
    this.phase = { kind: 'idle' };
    const ended = this.waiters;
    this.waiters = [];
    for (const w of ended) w.reject(new PreviewFailure('preview_disconnected', 'released off screen'));
  }

  private endConnection(): void {
    if (this.releaseTimer !== null) clearTimeout(this.releaseTimer);
    this.releaseTimer = null;
    this.clearAcks();
    this.endStations({ code: 'preview_disconnected', detail: 'the connection ended' });
    const connected = this.connected;
    this.connected = false;
    this.connectionID += 1;
    if (connected) this.options.transport.stop();
  }

  private settled(): Promise<void> {
    switch (this.phase.kind) {
      case 'live': return Promise.resolve();
      case 'failed': return Promise.reject(new PreviewFailure(this.phase.failure.code, this.phase.failure.detail));
      default: return new Promise((resolve, reject) => this.waiters.push({ load: this.loadID, resolve, reject }));
    }
  }

  /** A new load_id; whoever waited for an older one is answered that it was replaced. */
  private nextLoad(): number {
    this.loadID += 1;
    this.loadStarted = performance.now();
    this.framesReported = 0;
    this.endProgress();
    this.endPosition();
    const replaced = this.waiters;
    this.waiters = [];
    for (const w of replaced) w.reject(new PreviewFailure('superseded', 'replaced by a newer request'));
    return this.loadID;
  }

  /** True when it started a new connection. */
  private connect(): boolean {
    if (this.connected) return false;
    const id = ++this.connectionID;
    this.options.transport.start(this.options.service, (json, surface, sequence) => {
      if (id === this.connectionID) this.receive(json, surface, sequence);
    });
    this.connected = true;
    return true;
  }

  private reloadLater(): void {
    if (this.options.reload === undefined || this.reloads >= MAX_RELOADS) return;
    this.reloads += 1;
    const load = this.loadID;
    if (this.reloadTimer !== null) clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = null;
      // A newer load, or a preview off screen, is the page's to ask for.
      if (this.loadID === load && !this.connected && this.options.presenter.active) this.options.reload?.();
    }, this.options.reconnectAfter ?? 1000);
  }

  private awaitFirstFrame(expected: number): void {
    if (this.timeout !== null) clearTimeout(this.timeout);
    this.timeout = setTimeout(() => {
      this.timeout = null;
      if (this.loadID !== expected || this.phase.kind !== 'loading') return;
      // Paused off screen, the service draws nothing to wait for; the wait starts again on `resume`.
      if (!this.options.presenter.active) {
        this.options.log(`character preview load_id=${expected} no first frame yet: off screen, waits again on resume`);
        return;
      }
      this.fail({ code: 'preview_first_frame_timeout', detail: `no first frame within ${this.options.firstFrameTimeout ?? 15_000} ms` });
    }, this.options.firstFrameTimeout ?? 15_000);
  }

  private fail(failure: Failure): void {
    if (this.timeout !== null) clearTimeout(this.timeout);
    this.timeout = null;
    this.endProgress();
    this.endPosition();
    this.options.log(`character preview load_id=${this.loadID} failed: ${failure.code}${failure.detail !== undefined ? `: ${failure.detail}` : ''}`);
    if (this.connected && !this.servicePaused) {
      this.servicePaused = true;
      this.send({ op: 'pause' });
    }
    this.selection = null;
    this.phase = { kind: 'failed', failure };
    this.endStations(failure);
    const ended = this.waiters;
    this.waiters = [];
    for (const w of ended) w.reject(new PreviewFailure(failure.code, failure.detail));
  }

  private reportProgress(fraction: number): void {
    if (this.progressed === null) this.options.presenter.clear();
    this.progressed = fraction;
    this.options.progress?.(fraction);
  }

  private endProgress(): void {
    if (this.progressed === null) return;
    this.progressed = null;
    this.options.progress?.(null);
  }

  private endPosition(): void {
    if (!this.positioned) return;
    this.positioned = false;
    this.options.position?.(null);
  }

  private send(value: Record<string, unknown>): boolean {
    return this.options.transport.send(JSON.stringify(value));
  }

  private ack(sequence: number): void {
    if (this.send({ op: 'ack', sequence })) return;
    this.pendingAcks.add(sequence);
    // The renderer's ring bounds this set. Give a temporarily busy transport another chance to send.
    this.ackTimer ??= setTimeout(() => this.retryAcks(), 100);
  }

  private clearAcks(): void {
    if (this.ackTimer !== null) clearTimeout(this.ackTimer);
    this.ackTimer = null;
    this.pendingAcks.clear();
  }

  private retryAcks(): void {
    this.ackTimer = null;
    const sequences = [...this.pendingAcks];
    this.pendingAcks.clear();
    if (sequences.every((sequence) => this.send({ op: 'ack', sequence }))) return;

    const selection = this.selection;
    const resume = this.phase.kind === 'live' && this.options.presenter.active && !this.recoveredAcks;
    const at = this.stageAt, held = this.held;
    this.endConnection();
    if (resume && selection !== null) {
      this.recoveredAcks = true;
      this.options.log(`character preview load_id=${this.loadID} reconnecting after frame acknowledgment failed`);
      void this.load(selection).catch(() => { /* load reported the failure */ });
      if (selection.stage) {
        this.control({ op: 'seek', at });
        if (!held) this.control({ op: 'resume' });
      }
    } else this.fail({ code: 'preview_disconnected', detail: 'frame acknowledgment could not be sent' });
  }

  private receive(json: string, surface: S | null, sequence: number): void {
    let message: Record<string, unknown>;
    try {
      const v: unknown = JSON.parse(json);
      if (typeof v !== 'object' || v === null || Array.isArray(v)) return;
      message = v as Record<string, unknown>;
    } catch {
      return;
    }
    switch (message.event) {
      case 'error': {
        // A station the room lacks fails that request alone; the room stays on screen.
        if (message.op === 'station') {
          const f = eventFailure(message, { code: 'preview_request_invalid' });
          this.stations.shift()?.reject(new PreviewFailure(f.code, f.detail));
          return;
        }
        if (message.load_id !== this.loadID) return;
        const failure = eventFailure(message, { code: 'preview_pack_load_failed' });
        const selection = this.selection;
        if (this.roomSent !== null && selection !== null && this.phase.kind === 'loading') {
          // A service without rooms, or one that cannot load this one: the same load again without the room.
          this.options.log(`character preview load_id=${this.loadID} room ${this.roomSent} refused, loading without it: ${failure.code}`
            + `${failure.detail !== undefined ? `: ${failure.detail}` : ''}`);
          this.roomRefused.add(this.roomSent);
          const waiting = this.waiters;
          this.waiters = [];
          this.selection = null;
          this.load(selection).then(() => waiting.forEach((w) => w.resolve()), (e: Error) => waiting.forEach((w) => w.reject(e)));
          return;
        }
        this.fail(failure);
        return;
      }
      case 'station':
        this.stations.shift()?.resolve();
        return;
      case 'disconnected':
        if (!this.connected) return;
        this.connected = false;
        this.endConnection();
        // A service that is there but refuses this process (a `reason`) stays refused; one that went away comes back.
        const returns = this.selection !== null && failureOf(message) === null;
        this.fail(eventFailure(message, { code: 'preview_disconnected', detail: 'the preview service went away' }));
        if (returns) this.reloadLater();
        return;
      case 'progress':
        if (this.selection === null || message.load_id !== this.loadID || this.phase.kind !== 'loading' || typeof message.fraction !== 'number') return;
        this.reportProgress(message.fraction);
        return;
      case 'loaded':
        if (message.load_id === this.loadID && this.progressed !== null) this.reportProgress(0.95);
        return;
      case 'position': {
        const { t, duration, playing } = message;
        const action = this.selection?.action;
        if (this.selection?.stage !== true || action === undefined || message.load_id !== this.loadID || typeof t !== 'number'
          || typeof duration !== 'number' || typeof playing !== 'boolean') return;
        this.stageAt = t;
        // The `pause` a hide sends brings one more.
        if (!this.options.presenter.active) return;
        this.positioned = true;
        this.options.position?.({ t, duration, playing, action });
        return;
      }
      case 'stats': {
        if (this.selection === null || message.load_id !== this.loadID || typeof message.fps !== 'number') return;
        this.framesReported += 1;
        // The load's first, then at most one a minute.
        if (this.framesReported === 1 || performance.now() - this.statsLoggedAt >= 60_000) {
          this.statsLoggedAt = performance.now();
          const prepare = typeof message.prepare_ms === 'number' ? message.prepare_ms : 0;
          const gpu = typeof message.gpu_ms === 'number' ? message.gpu_ms.toFixed(1) : 'unreported';
          this.options.log(`character preview load_id=${this.loadID} fps=${message.fps.toFixed(1)} prepare_ms=${prepare.toFixed(1)} gpu_ms=${gpu}`);
        }
        return;
      }
      case 'frame':
        if (surface === null || this.selection === null || message.load_id !== this.loadID) return this.ack(sequence);
        this.render(surface, sequence, this.loadID);
        return;
      default:
    }
  }

  /** Draws the frame; the service reuses its surface once the GPU is done with it (`ack`). */
  private render(surface: S, sequence: number, load: number): void {
    if (!this.options.presenter.active) return this.ack(sequence);
    const connection = this.connectionID;
    this.options.presenter.present(surface, (drawn) => {
      if (!this.connected || this.connectionID !== connection) return;
      this.ack(sequence);
      if (!drawn || this.loadID !== load || this.phase.kind !== 'loading') return;
      this.phase = { kind: 'live' };
      this.reloads = 0;
      this.played = true;
      if (this.timeout !== null) clearTimeout(this.timeout);
      this.timeout = null;
      this.endProgress();
      this.options.log(`character preview load_id=${load} first_frame_ms=${Math.round(performance.now() - this.loadStarted)}`);
      const ready = this.waiters;
      this.waiters = [];
      for (const w of ready) w.resolve();
    });
  }
}
