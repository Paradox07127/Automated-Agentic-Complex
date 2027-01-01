// `avatar.preview.*` over the main window's preview.
import { existsSync } from 'node:fs';
import type { PlayControl } from '../../../../../protocol/ui-bridge/motion.mts';
import type { DanceLook } from '../../../../../protocol/ui-bridge/dances.mts';
import { i18n, sentenceKey } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import { knownFailure } from '../../common/agentd.ts';
import type { ErrorInput } from '../../common/error-record.ts';
import type { EventSource } from '../../common/page.ts';
import { sleep } from '../../common/sleep.ts';
import type { PreviewRect } from '../ops/preview.ts';
import type { MotionLibrary } from './library.ts';
import type { CameraView } from './session.ts';
import type { WindowPreview } from './window.ts';
import { codeFault, type Fault } from '../../../../../protocol/errors/fault.ts';

/** A generated clip's files, which agentd may delete at any time. */
export interface GeneratedFiles { meta: string; keys: string }

export type PreviewView = Pick<WindowPreview, 'place' | 'load' | 'sequence' | 'view' | 'look' | 'hide' | 'control' | 'camera' | 'setVolume' | 'onReload' | 'packagesChanged'>
  & { readonly progress: EventSource; readonly position: EventSource };

interface PreviewControllerOptions {
  view: PreviewView;
  /** The avatar's character, null before one is known, her appearance and the layer ids she has hidden. */
  avatar(): { character: string | null; appearance: string | null; hiddenLayers?: string[] };
  /** The character's motion library; null when the library does not have her. */
  library(character: string): Promise<MotionLibrary | null>;
  /** The character's remembered mod settings by appearance (`avatar.modSettings.*`). */
  modSettings(character: string): Record<string, Record<string, number>>;
  /** previewLook, under the look of the dance on the page, null for none, and what the page tries. */
  look(dance: string | null, tried: DanceLook | null): Record<string, unknown>;
  /** The dance `id` baked for the character, made first when it is not; `signal` gives up the wait. */
  dance(character: string, id: string, signal: AbortSignal): string | Promise<string>;
}

/** The one record of a failed bridge op: `preview_failed` for an `avatar.preview.*` op whose code tells
 *  its failure (protocol/errors/errors.json), else `op_failed`, whose `detail` is the key of the shell's own fixed sentence; any other
 *  detail may hold private text and is left out. */
export function opFailureRecord(op: string, { code, detail }: { code: string; detail?: string }, character: string | null, fault?: Fault): ErrorInput {
  if (!op.startsWith('avatar.preview.') || code === 'superseded' || code === 'op_failed' || !knownFailure(code)) {
    const why = detail === undefined ? undefined : sentenceKey(detail);
    return { component: 'bridge', code: 'op_failed', message: `${op} ${code}`, ...(why !== undefined && { detail: why }), req: op, ...(fault && { fault }) };
  }
  return { component: 'host', code: 'preview_failed', message: `${character ?? ''} ${code}`,
    ...(detail !== undefined && detail !== '' && { detail }), req: op, fault: codeFault(code) };
}

type Shown = { rect: PreviewRect; action: string | null; loop: boolean; revision: number; stage: boolean };
/** The same page selection: a resize or a new expression keeps it. */
const sameSelection = (a: Shown, b: Shown | null) => b !== null && a.action === b.action && a.revision === b.revision && a.stage === b.stage;

/** ms a new stage size has to hold before the view loads at it: the stage's transitions run 300 ms, and each output the
 *  service has not drawn builds its actor again. */
const SIZE_SETTLE_MS = 150;

export class PreviewController {
  private readonly options: PreviewControllerOptions;
  /** `{fraction}` while a load builds anew, null once none does. */
  readonly progress: EventSource;
  /** `{t, duration, playing}` of the stage load on screen, null once there is none. */
  readonly position: EventSource;
  /** The libraries read since a package last changed. */
  private libraries = new Map<string, MotionLibrary>();
  private request = 0;
  private placed: PreviewRect | null = null;
  /** When the stage's size has held for SIZE_SETTLE_MS (performance.now ms). */
  private settlesAt = 0;
  /** The page's last show, which a new expression or generated clip shows again; a hide keeps it, so the next show can tell a new
   *  selection from the same one. */
  private shown: Shown | null = null;
  /** The newest show's outcome, which a show it superseded answers with; null after a hide. */
  private latest: Promise<boolean> | null = null;
  private expression: { character: string; id: string } | null = null;
  /** The generated clip playing in place of the action, until the page shows another action or revision. */
  private generated: (GeneratedFiles & { character: string; take: number }) | null = null;
  /** Counts the plays of generated clips and what calls off one still fetching: a hide, another selection. */
  private takes = 0;
  /** Values the page's sliders are dragged to for what it shows, not saved yet. */
  private tried: DanceLook | null = null;
  /** Ends the wait for the dance the last load shows. */
  private making: AbortController | null = null;

  constructor(options: PreviewControllerOptions) {
    this.options = options;
    this.progress = options.view.progress;
    this.position = options.view.position;
    // The last show again reads the settings anew, as a settings save does.
    options.view.onReload(() => { void this.again().catch(() => { /* the load reported the failure */ }); });
  }

  /** Shows `action`, null for none; another `revision` plays the same action again. With `stage` it is the dance page's: without her
   *  own room, and `action` a dance with its camera and music, standing at 0 s until resumed.
   *  A show a newer one superseded (the page's, or an expression's or generated clip's) answers with the newer one's outcome. */
  show(rect: PreviewRect, action: string | null, loop: boolean, revision: number, stage = false): Promise<boolean> {
    const newer = (): Promise<boolean> | false | null => (this.latest === answer ? null : this.latest ?? false);
    const answer: Promise<boolean> = this.load({ rect, action, loop, revision, stage })
      .then((on) => newer() ?? on, (e: unknown) => newer() ?? Promise.reject(e));
    this.latest = answer;
    return answer;
  }

  private async load(shown: Shown): Promise<boolean> {
    const { rect, action, loop, revision, stage } = shown;
    this.request += 1;
    const expected = this.request;
    const anew = this.shown !== null && !sameSelection(shown, this.shown);
    if (anew) this.takes += 1;
    if (anew || (this.generated && !existsSync(this.generated.meta))) this.generated = null;
    if (this.shown?.action !== action || this.shown.stage !== stage) this.tried = null;
    this.shown = shown;
    if (this.placed !== null && (this.placed.w !== rect.w || this.placed.h !== rect.h)) this.settlesAt = performance.now() + SIZE_SETTLE_MS;
    this.placed = rect;
    this.options.view.place(rect);
    // The canvas follows each rect at once; the load waits until the size stops changing, and a newer show takes over.
    const settling = this.settlesAt - performance.now();
    if (settling > 0) {
      await sleep(settling);
      if (this.request !== expected) return false;
    }
    const id = this.options.avatar().character;
    if (id === null) throw new BridgeFailure('not_connected', 'no character on the avatar yet');
    const library = await this.libraryOf(id, stage ? null : action);
    const avatar = this.options.avatar();
    if (this.request !== expected || avatar.character !== id) return false;
    if (library === null) throw new BridgeFailure('unknown_character', `no motion library of ${id}`);
    const generated = this.generated?.character === id ? this.generated : null;
    let clip: string | null = null;
    if (action !== null && !stage) {
      const found = library.clips.find((c) => c.actionID === action);
      if (!found) throw new BridgeFailure('failed', i18n.t('appMain:preview.notPreviewable'));
      if (generated === null) clip = found.clip;
    }
    const before = this.making, making = this.making = new AbortController();
    const made = stage && action !== null ? (async () => this.options.dance(id, action, making.signal))() : null;
    // After the new wait began: the same dance shown again goes on being made.
    before?.abort();
    let folder: string | null;
    try {
      folder = await made;
    } catch (e) {
      if (this.request !== expected) return false;
      throw e;
    }
    if (this.request !== expected) return false;
    // The desktop's mod settings and look as of now, so the preview draws her the same; the page shows again when
    // it changes them.
    const mods = this.options.modSettings(id);
    const expression = this.expression?.character === id ? this.expression.id : null;
    return this.options.view.load({ package: library.package, overlay: library.overlay, character: library.character, clip, expression,
      appearance: avatar.appearance, request: revision, modSettings: Object.keys(mods).length > 0 ? mods : null,
      loop: loop && (clip !== null || folder !== null), stage, look: this.lookOf(shown),
      ...(avatar.hiddenLayers?.length ? { hiddenLayers: avatar.hiddenLayers } : {}),
      ...(folder !== null ? { dance: { id: action!, folder } } : {}),
      ...(generated ? { generated } : {}) });
  }

  /** Her motion library, read again when the one read before does not have `action`; null when agentd does not know her. */
  private async libraryOf(id: string, action: string | null): Promise<MotionLibrary | null> {
    const { libraries } = this, kept = libraries.get(id);
    if (kept && (action === null || kept.clips.some((c) => c.actionID === action))) return kept;
    const library = await this.options.library(id);
    // A package changed meanwhile: this may be the old one.
    if (libraries !== this.libraries) return this.libraryOf(id, action);
    if (library !== null) libraries.set(id, library);
    return library;
  }

  private lookOf({ stage, action }: Shown) { return this.options.look(stage ? action : null, this.tried); }

  /** Shows her last show as `tried` has it, null as saved, without loading her again. */
  tryLook(tried: DanceLook | null): void {
    this.tried = tried;
    this.lookChanged();
  }

  /** The look of a dance changed. */
  lookChanged(): void { if (this.shown !== null && this.placed !== null) this.options.view.look(this.lookOf(this.shown)); }

  /** Holds emotion pose `id` (null: none) on her face over her last show; false before the page has shown her. */
  facial(id: string | null): Promise<boolean> {
    const character = this.options.avatar().character;
    this.expression = id !== null && character !== null ? { character, id } : null;
    return this.again();
  }

  /** Plays the generated clip `fetch` finds in place of the action of her last show; false while she is not shown, or when her
   *  character, the page's selection or a newer call took over while it fetched. */
  async playGenerated(fetch: () => Promise<GeneratedFiles>): Promise<boolean> {
    const character = this.options.avatar().character;
    if (character === null) throw new BridgeFailure('not_connected', 'no character on the avatar yet');
    if (this.shown === null || this.placed === null) return false;
    const take = ++this.takes;
    const files = await fetch();
    if (take !== this.takes || this.options.avatar().character !== character) return false;
    this.generated = { ...files, character, take };
    return this.again();
  }

  private again(): Promise<boolean> {
    const s = this.shown;
    return s === null || this.placed === null ? Promise.resolve(false) : this.show(s.rect, s.action, s.loop, s.revision, s.stage);
  }

  hide(serviceEnding?: string): void {
    this.request += 1;
    this.takes += 1;
    this.placed = null;
    this.latest = null;
    this.tried = null;
    this.making?.abort();
    this.options.view.hide(serviceEnding);
  }

  /** A package was published, removed or baked again: the next show reads the library anew. */
  packagesChanged(): void {
    this.libraries = new Map();
    this.options.view.packagesChanged();
  }

  sequence(clips: string[], blendSeconds: number[]): Promise<void> { return this.options.view.sequence(clips, blendSeconds); }

  view(v: CameraView): void { this.options.view.view(v); }

  control(c: PlayControl): void { this.options.view.control(c); }

  camera(id: string, on: boolean): void { this.options.view.camera(id, on); }

  setVolume(gain: number): void { this.options.view.setVolume(gain); }
}
