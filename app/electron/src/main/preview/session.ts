// The character page's live preview from the desktop renderer: one connection while the window lives and the preview was on
// screen within RELEASE_AFTER_MS.
import type { PlayControl } from '../../../../../protocol/ui-bridge/motion.mts';
import type { DanceShot } from '../../../../../protocol/ui-bridge/dances.mts';
import { BridgeFailure } from '../../common/bridge.ts';
import { detailOf, type Failure, failureOf } from '../../common/c3.ts';

/** A frame's `surface` as the transport (native/mac/preview.m, pipe.ts) hands it over. */
export interface PreviewSurface {
  /** Eight bytes, for `sharedTexture.importSharedTexture`: this process's IOSurfaceRef on macOS, its NT handle on Windows. */
  handle: Buffer;
  width: number;
  height: number;
}

/** The way to the renderer (pipe.ts on Windows, window.ts's macTransport on macOS); a connection that fails or ends reports
 *  `{"event":"disconnected"}`, with a `reason` for the page when the renderer is there but cannot serve this process. */
export interface PreviewTransport<S> {
  start(onMessage: (message: Record<string, unknown>, surface: S | null, sequence: number) => void): void;
  send(message: Record<string, unknown>): boolean;
  stop(): void;
}

interface PreviewPresenter<S> {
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
  appearance: string | null;
  /** The page's selection revision: the same action again with a new one plays again. */
  request: number;
  modSettings: Record<string, Record<string, number>> | null;
  loop: boolean;
  /** previewLook (common/camera-model.ts); absent keeps the service's own. */
  look?: Record<string, unknown>;
  /** Output pixels [w, h] (previewOutput); absent keeps the service's 480×576. */
  output?: [number, number];
  /** Layer ids the desktop hides; absent shows every layer. */
  hiddenLayers?: string[];
  /** The dance page's: her own room stays out of the picture. */
  stage: boolean;
  /** A dance's id and baked folder, played as the stage: its camera and music, in place of `clip`. */
  dance?: { id: string; folder: string };
}

/** A stage load's `position`: `t` seconds of `duration` into its clip; `action` the dance it plays, `stageError` why what
 *  stands behind her does not show. */
interface StagePosition { t: number; duration: number; playing: boolean; action: string; stageError?: string }

/** Preview `view`: `turn` degrees on her camera yaw, `tilt` degrees on its pitch (±80), `zoom` the share 0.1–2 of the fitted
 *  frame shown, `pan` the shown centre's offset from the fit's in fitted-frame sizes (y down), `frame` where the fit sits in the
 *  output as x, y, w, h shares of it (y down), `silhouette` the share of its opacity her side view on the 3D stage is drawn at, `free` whether a dance is seen through the camera that follows her instead of its own. `shot`, `fov` and `aspect`, on a dance's stage: how
 *  much of her that camera shows, its vertical FOV in degrees, and the picture `zoom` and `pan` were made in. */
export interface CameraView {
  turn: number;
  tilt: number;
  zoom: number;
  pan: [number, number];
  frame: [number, number, number, number];
  silhouette: number;
  free: boolean;
  shot?: DanceShot;
  fov?: number;
  aspect?: number;
}

const DEFAULT_VIEW: CameraView = { turn: 0, tilt: 0, zoom: 1, pan: [0, 0], frame: [0, 0, 1, 1], silhouette: 0, free: false };

/** The most pixels a preview is drawn at; the service takes 240–4096 a side. */
const OUTPUT_MAX = { w: 4096, h: 1728 };
const OUTPUT_MIN = 240;
/** The device pixels `rect` (CSS px) takes at `scale` (device px per CSS px), in its shape within OUTPUT_MIN and OUTPUT_MAX. The width is a multiple
 *  of 4, as the service would make it. */
export function previewOutput(rect: { w: number; h: number }, scale: number): [number, number] {
  const k = Math.min(Math.max(scale, OUTPUT_MIN / rect.w, OUTPUT_MIN / rect.h), OUTPUT_MAX.w / rect.w, OUTPUT_MAX.h / rect.h);
  return [Math.max(OUTPUT_MIN, Math.floor((rect.w * k) / 4) * 4), Math.max(OUTPUT_MIN, Math.round(rect.h * k))];
}

interface SessionOptions<S> {
  transport: PreviewTransport<S>;
  presenter: PreviewPresenter<S>;
  log(line: string): void;
  /** The service went away under a preview on screen: ask for the page's last show again, so it loads with the settings as they are now. */
  reload?(): void;
  /** A load that builds anew: its share done (the service's `progress`, 0.95 at `loaded`); null once it is drawn, fails or is replaced. */
  progress?(fraction: number | null): void;
  /** The current stage load's position while on screen; null once there is none (another load, hidden, failed, gone). */
  position?(p: StagePosition | null): void;
}

type Phase = { kind: 'idle' | 'loading' | 'live' } | { kind: 'failed'; failure: Failure };

/** For a load's first frame. */
const FIRST_FRAME_MS = 15_000;
/** Off screen before the connection ends, so the service process exits and frees its GPU memory. */
const RELEASE_AFTER_MS = 20_000;
/** After the service went away before `reload`, and between tries while it is not back. */
const RECONNECT_AFTER_MS = 1000;
/** A stage this near to a place, seconds, stands there: positions come every 0.25 s, at double speed at most. */
const SETTLED_S = 1;
/** The service answers each command of a load with a position: `pause`, `loop`, `seek` and `resume`. */
const STRAY_POSITIONS = 4;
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

const sameSelection = (a: PreviewSelection, b: PreviewSelection | null) => b !== null && JSON.stringify(a) === JSON.stringify(b);
const lookLine = (look: Record<string, unknown>) => ({ v: 1, type: 'set_render', ...look });
/** The same picture but for `keys`. */
const sameBut = (a: PreviewSelection, b: PreviewSelection | null, ...keys: ('look' | 'output')[]) => {
  const without = Object.fromEntries(keys.map((key) => [key, undefined]));
  return b !== null && sameSelection({ ...a, ...without }, { ...b, ...without });
};
/** The same playback asked for again: only her look or output differ. */
const samePlayback = (a: PreviewSelection, b: PreviewSelection) =>
  a.character === b.character && a.clip === b.clip && a.generated?.take === b.generated?.take && a.loop === b.loop && a.request === b.request;

export class PreviewSession<S> {
  private readonly options: SessionOptions<S>;
  private selection: PreviewSelection | null = null;
  private phase: Phase = { kind: 'idle' };
  /** Callers waiting for the current load's first frame. */
  private readonly waiters: { resolve(): void; reject(e: Error): void }[] = [];
  /** The selection's clip has drawn (or a sequence replaced it): a rebuild of the same playback does not play it again. */
  private played = false;
  private sequenced = false;
  private connected = false;
  private outdated = false;
  private connectionID = 0;
  private servicePaused = false;
  private loadID = 0;
  private timeout?: ReturnType<typeof setTimeout>;
  private releaseTimer?: ReturnType<typeof setTimeout>;
  private ackTimer?: ReturnType<typeof setTimeout>;
  private reloadTimer?: ReturnType<typeof setTimeout>;
  private reloads = 0;
  private readonly pendingAcks = new Set<number>();
  private recoveredAcks = false;
  private loadStarted = 0;
  /** When the load's last `stats` line went to the log (performance.now ms). */
  private statsLoggedAt = -Infinity;
  /** The current load's last reported share; null when it reported none. */
  private progressed: number | null = null;
  private lastView: CameraView | null = null;
  /** The speed of every stage. */
  private rate = 1;
  private volume = 1;
  /** A stage load stands paused until the page resumes it. */
  private held = false;
  /** The presenter's `active` as of the last syncPlayback. */
  private onScreen = false;
  private stageAt = 0;
  /** How many positions may still tell of the start of a load whose stage goes back to `stageAt`. */
  private unsettled = 0;
  /** The part of the stage that repeats, seconds. */
  private part: [number, number] | null = null;
  /** The stage stands although the page did not pause it. */
  private ended = false;
  private positioned = false;
  /** The current load's `stage_error`. */
  private stageError: string | undefined;

  constructor(options: SessionOptions<S>) {
    this.options = options;
  }

  /** The service keeps the package it has read: the next load is of a new one. */
  packagesChanged(): void {
    this.outdated = true;
    this.syncPlayback();
  }

  /** `again`: the same load on a new connection, a stage from where it was. */
  load(value: PreviewSelection, again = false): Promise<void> {
    if (this.outdated && this.connected) this.endConnection();
    this.outdated = false;
    const changed = !sameSelection(value, this.selection);
    if (changed) this.recoveredAcks = false;
    // The service changes the character it has; it makes one anew for another `build`.
    if (changed && this.connected && value.look !== undefined && sameBut(value, this.selection, 'look')
      && JSON.stringify(value.look.build) === JSON.stringify(this.selection?.look?.build) && this.send({ op: 'look', look: lookLine(value.look) })) {
      this.selection = value;
      return this.settled();
    }
    if (!this.connected || changed) {
      const goesOn = (this.connected || again) && value.dance !== undefined && sameBut(value, this.selection, 'look', 'output');
      // The service keeps a view across loads and connections (a reload can reuse it), so a new connection sets this session's
      // first; a service that starts with it applies it to the actor its load builds.
      if (this.connect()) {
        this.send({ op: 'view', ...(this.lastView ?? DEFAULT_VIEW) });
        this.send({ op: 'volume', gain: this.volume });
      }
      // The service cannot keep a playhead across a load: a rebuild of a clip that has played draws her idle, a loop loops on,
      // a stage drawn at another size is put back where it was, any other stands at its start.
      const idle = value.dance === undefined && this.selection !== null && this.played && samePlayback(value, this.selection) && (this.sequenced || !value.loop);
      this.played = idle;
      this.sequenced = idle && this.sequenced;
      this.selection = value;
      this.phase = { kind: 'loading' };
      const expected = this.nextLoad();
      const message: Record<string, unknown> = { op: 'load', package: value.package, overlay: value.overlay, character: value.character,
        load_id: expected, ...(!value.stage && { room: true }) };
      if (value.clip !== null && !idle) message.clip = value.clip;
      if (value.generated !== undefined && !idle) message.generated = { meta: value.generated.meta, keys: value.generated.keys };
      if (value.expression !== null) message.expression = value.expression;
      if (value.appearance !== null) message.appearance = value.appearance;
      if (value.modSettings !== null) message.mod_settings = value.modSettings;
      if (value.loop && !idle) message.loop = true;
      if (value.look !== undefined) message.look = lookLine(value.look);
      if (value.output !== undefined) message.output = value.output;
      if (value.hiddenLayers !== undefined) message.hidden_layers = value.hiddenLayers;
      if (value.dance !== undefined) Object.assign(message, { dance: value.dance.folder, rate: this.rate });
      if (!this.send(message)) {
        this.fail(NOT_SENT);
        return this.settled();
      }
      // A load starts the service playing; a stage stands at its first frame, silent, until the page resumes it.
      this.servicePaused = value.dance !== undefined;
      this.held = goesOn ? this.held || this.ended : this.servicePaused;
      this.ended &&= goesOn;
      this.unsettled = goesOn ? STRAY_POSITIONS : 0;
      if (this.servicePaused) {
        if (!goesOn) {
          this.stageAt = 0;
          this.part = null;
        }
        this.onScreen = this.options.presenter.active;
        this.send({ op: 'pause' });
        if (this.part) {
          this.send({ op: 'loop', from: this.part[0], to: this.part[1] });
          this.stageAt = Math.min(Math.max(this.stageAt, this.part[0]), this.part[1]);
        }
        this.send({ op: 'seek', at: this.stageAt });
      }
      this.syncPlayback();
      this.awaitFirstFrame(expected);
    }
    return this.settled();
  }

  /** The load on its way or on screen in another look, if it takes that without a new one. */
  look(look: Record<string, unknown>): void {
    const old = this.selection?.look;
    if (!this.connected || old === undefined || JSON.stringify(look) === JSON.stringify(old) || JSON.stringify(look.build) !== JSON.stringify(old.build)) return;
    if (this.send({ op: 'look', look: lookLine(look) })) this.selection = { ...this.selection!, look };
  }

  async sequence(clips: string[], blendSeconds: number[]): Promise<void> {
    if (!this.connected || this.selection === null || this.phase.kind !== 'live') throw new BridgeFailure('preview_disconnected', 'no drawn load to sequence on');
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

  view(v: CameraView): void {
    this.lastView = v;
    if (this.connected) this.send({ op: 'view', ...v });
  }

  /** The presenter's `active` changed: `pause` or `resume` to match it. */
  syncPlayback(): void {
    const active = this.options.presenter.active;
    // Keep the last frame while visible. Once hidden this service cannot be reused for the new package.
    if (!active && this.connected && this.outdated) return this.release('released after package change');
    if (active || !this.connected) {
      clearTimeout(this.releaseTimer);
      this.releaseTimer = undefined;
    } else this.releaseTimer ??= setTimeout(() => this.release('released off screen'), RELEASE_AFTER_MS);
    if (!active) this.endPosition();
    const appeared = active && !this.onScreen;
    this.onScreen = active;
    if (!this.connected || this.selection === null) return;
    // Off screen the service draws nothing to wait for.
    if (appeared && this.phase.kind === 'loading') this.awaitFirstFrame(this.loadID);
    // `resume` would play an ended stage from its start.
    const paused = !active || this.held || this.ended;
    if (this.servicePaused === paused) {
      // A hide cleared the canvas: a standing stage draws its frame again.
      if (appeared && paused) this.send({ op: 'seek', at: this.stageAt });
      return;
    }
    this.servicePaused = paused;
    this.send({ op: paused ? 'pause' : 'resume' });
  }

  /** The level of a stage's music, 0–1. */
  setVolume(gain: number): void {
    this.volume = gain;
    if (this.connected) this.send({ op: 'volume', gain });
  }

  /** The dance `id`, where it is the stage, is seen through its own camera or through the one that follows her. */
  camera(id: string, on: boolean): void {
    if (this.connected && this.selection?.dance?.id === id) this.send({ op: 'camera', on });
  }

  /** What the page does to a stage load; nothing without one but its speed, which the next one takes. */
  control(c: PlayControl): void {
    if (c.op === 'rate') this.rate = c.rate;
    if (!this.connected || this.selection?.dance === undefined) return;
    if (c.op === 'loop') {
      this.part = c.part;
      this.send({ op: 'loop', ...(c.part && { from: c.part[0], to: c.part[1] }) });
      return;
    }
    if (c.op === 'seek') {
      this.unsettled = 0;
      this.stageAt = c.at;
      // Moved, an ended stage still stands.
      if (this.ended) this.held = this.servicePaused = true;
      this.ended = false;
    }
    if (c.op === 'seek' || c.op === 'rate' || c.op === 'shift') {
      this.send(c);
      return;
    }
    // Drawn again at its end, the service no longer knows that it was played to it.
    if (c.op === 'resume' && this.ended && this.servicePaused) this.send({ op: 'seek', at: 0 });
    if (c.op === 'resume') this.ended = false;
    // Sent even when it seems to change nothing: a stage played to its end stands, and `resume` plays it again from 0.
    this.held = c.op === 'pause';
    this.servicePaused = this.held;
    this.send({ op: c.op });
    this.syncPlayback();
  }

  disconnect(detail = 'the window closed'): void {
    this.selection = null;
    this.release(detail);
  }

  /** An off-screen release keeps the selection so the next load does not replay a drawn one-shot. */
  private release(detail: string): void {
    if (this.connected) this.options.log(`character preview load_id=${this.loadID} ${detail}`);
    clearTimeout(this.reloadTimer);
    this.endConnection();
    clearTimeout(this.timeout);
    this.endProgress();
    this.endPosition();
    this.phase = { kind: 'idle' };
    this.reject('preview_disconnected', detail);
  }

  private endConnection(): void {
    clearTimeout(this.releaseTimer);
    this.releaseTimer = undefined;
    clearTimeout(this.ackTimer);
    this.ackTimer = undefined;
    this.pendingAcks.clear();
    const connected = this.connected;
    this.connected = false;
    this.connectionID += 1;
    if (connected) this.options.transport.stop();
  }

  private settled(): Promise<void> {
    switch (this.phase.kind) {
      case 'live': return Promise.resolve();
      case 'failed': return Promise.reject(new BridgeFailure(this.phase.failure.code, this.phase.failure.detail ?? ''));
      default: return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
    }
  }

  /** A new load_id; whoever waited for an older one is answered that it was replaced. */
  private nextLoad(): number {
    this.loadID += 1;
    this.loadStarted = performance.now();
    this.statsLoggedAt = -Infinity;
    this.endProgress();
    this.endPosition();
    this.reject('superseded', 'replaced by a newer request');
    return this.loadID;
  }

  private connect(): boolean {
    if (this.connected) return false;
    const id = ++this.connectionID;
    this.options.transport.start((message, surface, sequence) => {
      if (id === this.connectionID) this.receive(message, surface, sequence);
    });
    this.connected = true;
    return true;
  }

  /** False when it is not tried again. */
  private reloadLater(): boolean {
    if (this.options.reload === undefined || this.reloads >= MAX_RELOADS) return false;
    this.reloads += 1;
    const load = this.loadID;
    clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => {
      // A newer load, or a preview off screen, is the page's to ask for.
      if (this.loadID !== load || this.connected) return;
      if (this.options.presenter.active) this.options.reload?.();
      // Whoever still waits gets what comes of that one.
      this.reject('superseded', 'asked for again');
    }, RECONNECT_AFTER_MS);
    return true;
  }

  private awaitFirstFrame(expected: number): void {
    clearTimeout(this.timeout);
    this.timeout = setTimeout(() => {
      if (this.loadID !== expected || this.phase.kind !== 'loading') return;
      // Paused off screen, the service draws nothing to wait for; the wait starts again on `resume`.
      if (!this.options.presenter.active) {
        this.options.log(`character preview load_id=${expected} no first frame yet: off screen, waits again on resume`);
        return;
      }
      this.fail({ code: 'preview_first_frame_timeout', detail: `no first frame within ${FIRST_FRAME_MS} ms` });
    }, FIRST_FRAME_MS);
  }

  private fail(failure: Failure): void {
    clearTimeout(this.timeout);
    this.endProgress();
    this.endPosition();
    this.options.log(`character preview load_id=${this.loadID} failed: ${failure.code}${failure.detail !== undefined ? `: ${failure.detail}` : ''}`);
    if (this.connected && !this.servicePaused) {
      this.servicePaused = true;
      this.send({ op: 'pause' });
    }
    this.selection = null;
    this.phase = { kind: 'failed', failure };
    this.reject(failure.code, failure.detail ?? '');
  }

  private reject(code: string, detail: string): void {
    for (const w of this.waiters.splice(0)) w.reject(new BridgeFailure(code, detail));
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
    return this.options.transport.send(value);
  }

  private ack(sequence: number): void {
    if (this.send({ op: 'ack', sequence })) return;
    this.pendingAcks.add(sequence);
    // The renderer's ring bounds this set. Give a temporarily busy transport another chance to send.
    this.ackTimer ??= setTimeout(() => this.retryAcks(), 100);
  }

  private retryAcks(): void {
    this.ackTimer = undefined;
    const sequences = [...this.pendingAcks];
    this.pendingAcks.clear();
    if (sequences.every((sequence) => this.send({ op: 'ack', sequence }))) return;

    const selection = this.selection;
    const resume = this.phase.kind === 'live' && this.options.presenter.active && !this.recoveredAcks;
    this.endConnection();
    if (resume && selection !== null) {
      this.recoveredAcks = true;
      this.options.log(`character preview load_id=${this.loadID} reconnecting after frame acknowledgment failed`);
      void this.load(selection, true).catch(() => { /* load reported the failure */ });
    } else this.fail({ code: 'preview_disconnected', detail: 'frame acknowledgment could not be sent' });
  }

  private receive(message: Record<string, unknown>, surface: S | null, sequence: number): void {
    switch (message.event) {
      case 'error':
        if (message.load_id === this.loadID) this.fail(eventFailure(message, { code: 'preview_pack_load_failed' }));
        return;
      case 'disconnected':
        if (!this.connected) return;
        this.endConnection();
        // A service that is there but refuses this process (a `reason`) stays refused; one that went away comes back.
        const returns = this.selection !== null && failureOf(message) === null && this.reloadLater();
        // A load still on its way waits for that, as a renderer restart takes the service away for a moment.
        if (returns && this.phase.kind === 'loading' && !this.sequenced) return clearTimeout(this.timeout);
        this.fail(eventFailure(message, { code: 'preview_disconnected', detail: 'the preview service went away' }));
        return;
      case 'progress':
        if (this.selection === null || message.load_id !== this.loadID || this.phase.kind !== 'loading' || typeof message.fraction !== 'number') return;
        this.reportProgress(message.fraction);
        return;
      case 'loaded':
        if (message.load_id !== this.loadID) return;
        this.stageError = typeof message.stage_error === 'string' ? message.stage_error : undefined;
        if (this.progressed !== null) this.reportProgress(0.95);
        return;
      case 'position': {
        const { t, duration, playing } = message;
        const action = this.selection?.dance?.id;
        if (action === undefined || message.load_id !== this.loadID || typeof t !== 'number'
          || typeof duration !== 'number' || typeof playing !== 'boolean') return;
        if (this.unsettled > 0 && Math.abs(t - this.stageAt) > SETTLED_S) {
          this.unsettled -= 1;
          return;
        }
        this.unsettled = 0;
        this.stageAt = t;
        // The `pause` a hide sends brings one more.
        if (!this.options.presenter.active) return;
        if (!this.held) this.ended = !playing && duration - t < SETTLED_S;
        this.positioned = true;
        this.options.position?.({ t, duration, playing, action, ...(this.stageError !== undefined && { stageError: this.stageError }) });
        return;
      }
      case 'stats': {
        if (this.selection === null || message.load_id !== this.loadID || typeof message.fps !== 'number') return;
        if (performance.now() - this.statsLoggedAt < 60_000) return;
        this.statsLoggedAt = performance.now();
        this.options.log(`character preview load_id=${this.loadID} fps=${message.fps.toFixed(1)} prepare_ms=${String(message.prepare_ms)} gpu_ms=${String(message.gpu_ms)}`);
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
      clearTimeout(this.timeout);
      this.endProgress();
      this.options.log(`character preview load_id=${load} first_frame_ms=${Math.round(performance.now() - this.loadStarted)}`);
      for (const w of this.waiters.splice(0)) w.resolve();
    });
  }
}
