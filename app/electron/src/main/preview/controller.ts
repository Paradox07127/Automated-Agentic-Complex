// `avatar.preview.*` over the main window's preview: the current character, playing the
// first archive clip of the action, a generated clip or her idle, with the expression picked for her.
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure, type Reply } from '../../common/bridge.ts';
import { knownFailure } from '../../common/agentd.ts';
import type { ErrorInput } from '../../common/error-record.ts';
import type { EventSource } from '../../common/page.ts';
import { sleep } from '../../common/sleep.ts';
import type { PreviewHost, PreviewRect } from '../ops/preview.ts';
import { sceneReport, type LaunchedRoom } from '../commands/stations.ts';
import type { MotionLibrary } from './library.ts';
import type { CameraView, PreviewRoom, PreviewSelection, StageControl, StationRequest } from './session.ts';

/** A generated clip's files, as `avatar.preview.playGenerated` wrote them. */
export interface GeneratedFiles { meta: string; keys: string }

/** The preview in the main window. */
export interface PreviewView {
  /** Shows the preview over `rect`, CSS px of the page's viewport; nothing without a window. */
  place(rect: PreviewRect): void;
  /** Plays `selection` in the placed preview; true once it is drawn, false without a preview. */
  load(selection: PreviewSelection): Promise<boolean>;
  /** Preview `sequence` in the drawn preview; `unavailable` without one. */
  sequence(clips: string[], blendSeconds: number[]): Promise<void>;
  /** Preview `view`; nothing without a preview. */
  view(v: CameraView): void;
  hide(): void;
  /** `{fraction}` while a load builds anew, null once none does. */
  readonly progress: EventSource;
  /** The stage load's pause, resume or seek; nothing without one. */
  control(c: StageControl): void;
  /** `{t, duration, playing}` of the stage load on screen, null once there is none. */
  readonly position: EventSource;
  /** The room the drawn load shows her in; null or absent without one. */
  readonly room?: PreviewRoom | null;
  /** Preview `station` over the room load; absent where the view draws no room. */
  station?(r: StationRequest): Promise<void>;
  /** `f` is called when the view lost its service under a preview on screen; absent where the view has none to lose. */
  onReload?(f: () => void): void;
}

/** What a show asks of the room: she opens at `station` (absent: the room's default) through `camera`. */
export interface RoomWant { station?: string; camera?: string }

/** `avatar.preview.room`: the selected room scene and its stations' summary (stations.json), and where the preview shows her. */
export interface PreviewRoomState {
  /** The selected room scene's project id; null when none is selected. */
  scene: string | null;
  /** The drawn preview shows her in that room. */
  on: boolean;
  station: string | null;
  camera: string | null;
  default: string | null;
  stations: { id: string; cameras: string[]; when: string[]; side: string | null }[];
}

const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);

export interface PreviewControllerOptions {
  view: PreviewView;
  /** The avatar's character, null before one is known, her appearance and the layer ids she has hidden. */
  avatar(): { character: string | null; appearance: string | null; hiddenLayers?: string[] };
  /** The character's motion library; null when the library does not have her. */
  library(character: string): Promise<MotionLibrary | null>;
  /** The character's remembered mod settings by appearance (`avatar.modSettings.*`). */
  modSettings?(character: string): Record<string, Record<string, number>>;
  /** The desktop renderer's lookArguments from the saved settings; absent leaves the service's own. */
  renderArgs?(): string[];
  /** The selected room scene a show with a room draws her in; null or absent without one. */
  room?(): LaunchedRoom | null;
}

const hostError = (text: string) => new BridgeFailure('failed', text);

/** The `preview_failed` record of a failed `avatar.preview.*` op whose code is one of protocol/errors/errors.json's; null for
 *  another op, a success, a superseded show or a bridge refusal. */
export function previewFailureRecord(op: unknown, reply: Reply, character: string | null): ErrorInput | null {
  if (typeof op !== 'string' || !op.startsWith('avatar.preview.') || reply.ok || reply.error.code === 'superseded'
    || !knownFailure(reply.error.code)) return null;
  const detail = reply.error.detail;
  return { component: 'host', code: 'preview_failed', message: `${character ?? ''} ${reply.error.code}`,
    ...(detail !== undefined && detail !== '' && { detail }), req: op };
}

type Shown = { rect: PreviewRect; action: string | null; loop: boolean; revision: number; stage: boolean; room: RoomWant | null };
/** The same page selection: a resize or a new expression keeps it. */
const sameSelection = (a: Shown, b: Shown | null) => b !== null && a.action === b.action && a.revision === b.revision && a.stage === b.stage
  && (a.room === null) === (b.room === null);

/** ms a new stage size has to hold before the view loads at it: the stage's transitions run 300 ms, and each output the
 *  service has not drawn builds its actor again. */
const SIZE_SETTLE_MS = 150;

export class PreviewController implements PreviewHost {
  private readonly options: PreviewControllerOptions;
  private readonly libraries = new Map<string, Promise<MotionLibrary | null>>();
  private request = 0;
  /** The rect placed last, null after a hide. */
  private placed: PreviewRect | null = null;
  /** The page's last show, which a new expression or generated clip shows again; a hide keeps it, so the next show can tell a new
   *  selection from the same one. */
  private shown: Shown | null = null;
  /** The newest show's outcome, which a show it superseded answers with; null after a hide. */
  private latest: Promise<boolean> | null = null;
  /** The expression she plays, for the character it was picked on. */
  private expression: { character: string; id: string } | null = null;
  /** The generated clip playing in place of the action, until the page shows another action or revision. */
  private generated: (GeneratedFiles & { character: string; take: number }) | null = null;
  private takes = 0;
  /** Where `station` last moved her in the room `dir`; a later show of that room that names no station opens there. */
  private at: PreviewRoom | null = null;

  constructor(options: PreviewControllerOptions) {
    this.options = options;
    // The last show again reads the settings anew, as a settings save does.
    options.view.onReload?.(() => { void this.again().catch(() => { /* the load reported the failure */ }); });
  }

  get progress(): EventSource {
    return this.options.view.progress;
  }

  get position(): EventSource {
    return this.options.view.position;
  }

  /** A show a newer one superseded (the page's, or an expression's or generated clip's) answers with the newer one's outcome. */
  show(rect: PreviewRect, action: string | null, loop: boolean, revision: number, stage = false, room: RoomWant | null = null): Promise<boolean> {
    const newer = (): Promise<boolean> | null => (this.latest !== answer ? this.latest : null);
    const answer: Promise<boolean> = this.load({ rect, action, loop, revision, stage, room })
      .then((on) => (on ? true : newer() ?? false), (e: unknown) => newer() ?? Promise.reject(e));
    this.latest = answer;
    return answer;
  }

  private async load(shown: Shown): Promise<boolean> {
    const { rect, action, loop, revision, stage, room: want } = shown;
    this.request += 1;
    const expected = this.request;
    if (this.shown !== null && !sameSelection(shown, this.shown)) this.generated = null;
    this.shown = shown;
    const resized = this.placed !== null && (this.placed.w !== rect.w || this.placed.h !== rect.h);
    this.placed = rect;
    this.options.view.place(rect);
    // The canvas follows each rect at once; the load waits until the size stops changing, and a newer show takes over.
    if (resized) {
      await sleep(SIZE_SETTLE_MS);
      if (this.request !== expected) return false;
    }
    const id = this.options.avatar().character;
    if (id === null) throw new BridgeFailure('not_connected', 'no character on the avatar yet');
    let task = this.libraries.get(id) ?? this.options.library(id);
    this.libraries.set(id, task);
    let library: MotionLibrary | null;
    try {
      library = await task;
      if (action !== null && library?.clips.some((c) => c.actionID === action) !== true && this.request === expected) {
        task = this.options.library(id);
        this.libraries.set(id, task);
        library = await task;
      }
    } catch (e) {
      if (this.libraries.get(id) === task) this.libraries.delete(id);
      throw e;
    }
    const avatar = this.options.avatar();
    if (this.request !== expected || avatar.character !== id) return false;
    if (library === null) throw new BridgeFailure('unknown_character', `no motion library of ${id}`);
    const generated = this.generated?.character === id ? this.generated : null;
    let clip: string | null = null;
    if (action !== null) {
      const found = library.clips.find((c) => c.actionID === action);
      if (!found) throw hostError(i18n.t('appMain:preview.notPreviewable'));
      if (generated === null) clip = found.clip;
    }
    // The desktop's mod settings and render arguments as of now, so the preview draws her the same; the page shows again when
    // it changes them.
    const mods = this.options.modSettings?.(id) ?? {};
    const renderArgs = this.options.renderArgs?.();
    const expression = this.expression?.character === id ? this.expression.id : null;
    const launched = want === null ? null : this.options.room?.() ?? null;
    if (launched === null || this.at?.dir !== launched.dir) this.at = null;
    // The station this show asks for wins over where she was moved last; a show without one opens where she is.
    const asked = launched === null || want?.station === undefined ? null
      : { dir: launched.dir, station: want.station, ...(want.camera !== undefined && { camera: want.camera }) };
    const opening = asked ?? this.at ?? (launched === null ? null : { dir: launched.dir, ...(want?.camera !== undefined && { camera: want.camera }) });
    const drew = await this.options.view.load({ package: library.package, overlay: library.overlay, character: library.character, clip, expression,
      rate: 1, appearance: avatar.appearance, request: revision, modSettings: Object.keys(mods).length > 0 ? mods : null,
      loop: loop && clip !== null, ...(renderArgs && { renderArgs }),
      ...(avatar.hiddenLayers?.length ? { hiddenLayers: avatar.hiddenLayers } : {}),
      ...(stage && action !== null && generated === null ? { stage: true, action } : {}),
      ...(generated ? { generated: { meta: generated.meta, keys: generated.keys, take: generated.take } } : {}),
      ...(opening !== null && { room: opening }) });
    const drawn = this.options.view.room ?? null;
    if (!drew || asked === null || this.request !== expected || drawn?.dir !== asked.dir) return drew;
    // A load of the room already drawn leaves her where she stood: `station` moves her to the asked one.
    this.at = drawn;
    if (this.roomState().station !== asked.station) await this.station(asked);
    return drew;
  }

  /** Moves her to `r.station` in the drawn room preview; `unavailable` without one, the service's error for a station it lacks. */
  async station(r: StationRequest): Promise<void> {
    const room = this.options.view.room ?? null;
    if (room === null || !this.options.view.station) throw new BridgeFailure('unavailable', 'no room preview');
    await this.options.view.station(r);
    this.at = { dir: room.dir, station: r.station, ...(r.camera !== undefined && { camera: r.camera }) };
  }

  roomState(): PreviewRoomState {
    const launched = this.options.room?.() ?? null;
    const report = sceneReport(launched);
    const stations = report.scene === null ? [] : report.stations.flatMap((s) => {
      const id = text(s.id);
      if (id === null) return [];
      return [{ id, cameras: s.cameras.flatMap((c) => text(c) ?? []), when: Array.isArray(s.when) ? s.when.flatMap((w) => text(w) ?? []) : [],
        side: text(s.side) }];
    });
    const fallback = report.scene === null ? null : text(report.default);
    const drawn = this.options.view.room ?? null;
    const on = launched !== null && drawn !== null && drawn.dir === launched.dir;
    const shown = on ? (this.at ?? drawn) : null;
    const station = shown === null ? null : (shown.station ?? fallback);
    const camera = shown === null ? null : (shown.camera ?? stations.find((s) => s.id === station)?.cameras[0] ?? null);
    return { scene: launched?.id ?? null, on, station, camera, default: fallback, stations };
  }

  /** Holds emotion pose `id` (null: none) on her face over her last show; false before the page has shown her. */
  facial(id: string | null): Promise<boolean> {
    const character = this.options.avatar().character;
    this.expression = id !== null && character !== null ? { character, id } : null;
    return this.again();
  }

  /** Plays the generated clip `fetch` writes in place of the action of her last show; false while she is not shown, or when her
   *  character or the page's selection changed while it fetched. */
  async playGenerated(fetch: () => Promise<GeneratedFiles>): Promise<boolean> {
    const character = this.options.avatar().character;
    if (character === null) throw new BridgeFailure('not_connected', 'no character on the avatar yet');
    const s = this.shown;
    if (s === null || this.placed === null) return false;
    const files = await fetch();
    if (this.placed === null || !sameSelection(s, this.shown) || this.options.avatar().character !== character) return false;
    this.takes += 1;
    this.generated = { ...files, character, take: this.takes };
    return this.again();
  }

  private again(): Promise<boolean> {
    const s = this.shown;
    return s === null || this.placed === null ? Promise.resolve(false) : this.show(s.rect, s.action, s.loop, s.revision, s.stage, s.room);
  }

  hide(): void {
    this.request += 1;
    this.placed = null;
    this.latest = null;
    this.options.view.hide();
  }

  /** A package was published, removed or baked again: the next show reads the library anew. */
  packagesChanged(): void {
    this.libraries.clear();
  }

  sequence(clips: string[], blendSeconds: number[]): Promise<void> {
    return this.options.view.sequence(clips, blendSeconds);
  }

  view(v: CameraView): void {
    this.options.view.view(v);
  }

  control(c: StageControl): void {
    this.options.view.control(c);
  }
}
