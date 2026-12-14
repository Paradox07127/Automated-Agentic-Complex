// Where the avatar stands on the desktop: it follows the renderer's reports
// over C3, remembers them in the support dir's files, sends `move_window` and `set_placement`, and gives the launch its
// `--agentic-complex-placement`. Platform-free: the displays and C3's coordinates come through `space`.
import { join } from 'node:path';
import { selectedStudio } from '../renderer/studio.ts';
import { localScenes } from '../renderer/scenes.ts';
import { type ResizeStart, resizeStart } from '../../common/avatar-resize.ts';
import { type C3Message, MAX_COORDINATE } from '../../common/c3.ts';
import { currentScreen } from '../../common/current-screen.ts';
import { type Capsule, capsuleHit } from '../../common/desktop-hover.ts';
import { capsuleBounds, KeepClearState, type KeepClearRect } from '../../common/keepclear.ts';
import {
  type AvatarPlacement, defaultAnchor, defaultOrigin, type DisplayKey, launchDisplay, placementArgument, type Point, readPlacement, type Rect, savedFullscreenScale,
  type ScreenInfo, windowTarget,
} from '../../common/placement.ts';
import type { PlacementSpace } from '../platform/screens.ts';
import type { CommandResult, LinkEvent } from '../renderer/link.ts';
import { PlacementFiles, readGround, readPlacements, readState, saveGround } from './store.ts';

/** What the placement needs of the host link. */
export interface PlacementLink {
  readonly capabilities: string[];
  readonly currentCharacter: string | null;
  readonly hidden: boolean;
  on(listener: (e: LinkEvent) => void): () => void;
  send(m: C3Message): boolean;
  sendMoveWindow(x: number, y: number): boolean;
  sendSetPlacement(p: { x?: number; y?: number; scale?: number; ground?: number }, onResult?: (r: CommandResult) => void): boolean;
}

export interface PlacerOptions {
  link: PlacementLink;
  supportDir: string;
  space: PlacementSpace;
  /** config.json `stay_mode` is `stay` or `framing` is `bust`: she gives way to nothing. */
  stayInPlace(): boolean;
  /** Seconds since the user last pressed a key. */
  keyIdle(): number;
  /** The main window's frame in the placement space while it is on screen; null otherwise. */
  mainWindow(): Rect | null;
  /** The user's screen targets in the placement space, read with the main window's. */
  keepClearSources?(): KeepClearRect[];
  /** Placement units per point on the display under `p` (placement space), else on the main one. */
  unitAt(p: Point): number;
  log(line: string): void;
  /** Seconds; tests drive it. */
  clock?(): number;
}

/** HostLink's tick, which runs the keep-clear check. */
const TICK = 0.1;
/** Seconds between reads of the keep-clear sources. */
const SOURCES_READ = 0.25;
/** A `ground` the renderer answered `busy` (a drag or a switch) or `unsupported` (no frame yet) goes again this much later, at
 *  most GROUND_TRIES times in a row. */
const GROUND_RETRY = 0.5;
const GROUND_TRIES = 60;

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const middle = (r: Rect): Point => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });

export class AvatarPlacer {
  private readonly o: PlacerOptions;
  private readonly files: PlacementFiles;
  private sceneFiles: PlacementFiles | null = null;
  private readonly clock: () => number;
  private unsubscribe: (() => void) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** The connection's latest `window_frame`, in the placement space, and its viewport; null before one. */
  private frame: Rect | null = null;
  private c3Frame: Rect | null = null;
  private viewport: 'window' | 'fullscreen' | null = null;
  private dragging = false;
  private placement: AvatarPlacement | null = null;
  private body: Rect | null = null;
  /** When `body` came (`clock`), and the host's `visual` rect sent with it in the global space. */
  private bodyAt: number | null = null;
  private visual: Rect | null = null;
  /** Her head capsule's disc sent with `body`, in the placement space; null when the renderer left it out. */
  private head: Rect | null = null;
  /** Her locked standing width over `body`'s height, sent with it, in the placement space; keep-clear tests it in place of `body`. */
  private stand: Rect | null = null;
  /** `body`'s capsules in the placement space, for the pointer's hit. */
  private capsules: Capsule[] = [];
  private keepClear = new KeepClearState();
  /** The keep-clear sources as last read, and when. */
  private sources: KeepClearRect[] = [];
  private sourcesAt = -Infinity;
  /** The first `window_frame` after a hello places the window. */
  private needsPlacement = false;
  /** The size slider's last value, or the reported scale. */
  private scaleSetting: number | null = null;
  private keepClearOfMainOn = false;
  /** Her standing line the renderer should hold, in points (DIP); null while none is saved or set. */
  private ground: number | null = null;
  private resizeFoot: ((foot: { x: number; y: number }) => void) | null = null;
  /** When the refused `ground` goes again, and how many times it went in a row. */
  private groundRetryAt: number | null = null;
  private groundTries = 0;
  /** A hello came and no loss since. */
  private linked = false;
  /** placeAgain's config.json while no renderer is linked; the next hello places her with it. */
  private placeAtHello: Record<string, unknown> | null = null;
  private readonly key: DisplayKey = (id) => this.o.space.displayKey(id);

  constructor(options: PlacerOptions) {
    this.o = options;
    this.files = new PlacementFiles(options.supportDir);
    this.clock = options.clock ?? (() => performance.now() / 1000);
  }

  start(): void {
    this.unsubscribe ??= this.o.link.on((e) => this.event(e));
    this.timer ??= setInterval(() => this.tick(), TICK * 1000);
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** The value of `--agentic-complex-placement` for a fullscreen launch: the character's place on its launch display (else
   *  that display's default anchor) at her latest scale (else the one saved there). */
  launchPlacement(character: string, settings: Record<string, unknown> = {}): string | null {
    const room = selectedStudio(settings, this.o.supportDir, character);
    const scene = room ?? (settings.viewport !== 'window' && settings.scene_mode === 'box'
      ? localScenes(this.o.supportDir, typeof settings.scene_id === 'string' ? settings.scene_id : '', character)[0] : null);
    this.sceneFiles = scene?.position ? new PlacementFiles(join(this.o.supportDir, 'scene-placements', room ? join('projects', room.id) : scene.value)) : null;
    const screens = this.o.space.screens();
    if (screens.length === 0) return null;
    const state = readState(this.o.supportDir);
    const display = launchDisplay(state, character, screens, this.key)!, name = this.key(display.id);
    if (this.sceneFiles && scene?.position) {
      const previous = name === null ? undefined : this.sceneFiles.placements[character]?.[String(name)];
      const point = previous ?? scene.position(display.visibleFrame);
      return placementArgument({ ...this.o.space.pointToC3(point), scale: point.scale });
    }
    const p = name === null ? undefined : readPlacements(this.o.supportDir)[character]?.[String(name)];
    const scale = savedFullscreenScale(state, character) ?? p?.scale;
    if (scale === undefined) return null;
    const anchor = this.o.space.pointToC3(p ?? defaultAnchor(display.visibleFrame, this.unitOn(display)));
    return placementArgument({ ...anchor, scale });
  }

  /** `avatar.setScale`: sends when the value differs from the last one known. */
  setScale(scale: number): void {
    if (scale === this.scaleSetting) return;
    const known = this.scaleSetting !== null;
    this.scaleSetting = scale;
    if (known) this.o.link.sendSetPlacement({ scale });
  }

  /** 调整大小's start with her standing line; null before a `window_frame`. */
  resizeStart(): (ResizeStart & { ground: number }) | null {
    const start = resizeStart(this.viewport === 'fullscreen', this.placement, this.frame, this.o.space.screens(), (p) => this.o.unitAt(p));
    return start && { ...start, ground: this.ground ?? 0 };
  }

  /** She stands on the 地面高度 row's line, its rollback on Esc too; the window viewport has no floor and takes none. */
  resizeGround(ground: number): void {
    if (this.viewport !== 'fullscreen') return;
    this.ground = ground;
    this.sendGround();
  }

  /** She follows the resize frame, its rollback on Esc too. */
  resizePreview(scale: number, preview: Rect): void {
    this.applyResize(scale, preview);
  }

  /** While 调整大小 is open: her fullscreen anchor (placement space) from each `placement` report, as a 地面高度 edit moves it. */
  followResize(listener: ((foot: { x: number; y: number }) => void) | null): void {
    this.resizeFoot = listener;
  }

  /** 完成: she ends where the preview was; a window remembers it. Her fullscreen standing line is remembered per character. */
  resizeCommit(scale: number, preview: Rect, ground: number): void {
    this.applyResize(scale, preview);
    if (this.viewport !== 'fullscreen') {
      this.recordPosition(preview);
      return;
    }
    if (ground !== (this.ground ?? 0)) this.resizeGround(ground);
    else this.ground = ground;
    const character = this.o.link.currentCharacter;
    if (character !== null) saveGround(this.o.supportDir, character, ground);
  }

  /** `ground` as set_placement; again after a `busy` or `unsupported` answer while it is still the one she should hold. */
  private sendGround(retry = false): void {
    const g = this.ground;
    this.groundRetryAt = null;
    this.groundTries = retry ? this.groundTries + 1 : 0;
    if (g === null) return;
    this.o.link.sendSetPlacement({ ground: g }, (r) => {
      if (r.ok || (r.reason !== 'busy' && r.reason !== 'unsupported') || this.ground !== g || this.groundTries >= GROUND_TRIES) return;
      this.groundRetryAt = this.clock() + GROUND_RETRY;
    });
  }

  private applyResize(scale: number, preview: Rect): void {
    if (this.viewport === 'fullscreen') {
      // The preview keeps her foot where resize mode began, which a 地面高度 edit has since moved; scale alone keeps her anchor.
      this.o.link.sendSetPlacement({ scale });
      return;
    }
    // The window viewport takes scale alone and keeps the window's bottom centre, so the window first moves
    // its bottom centre onto the preview's.
    const frame = this.frame;
    if (frame) this.moveWindow({ x: preview.x + preview.w / 2 - frame.w / 2, y: preview.y }, frame);
    this.o.link.sendSetPlacement({ scale });
  }

  /** 放回默认位置: the anchor's screen's default anchor (fullscreen), or the default window position, remembered. */
  resetPosition(): void {
    const screens = this.o.space.screens();
    if (this.viewport === 'fullscreen') {
      const anchored = this.placement && screens.find((s) => s.id === this.placement!.displayId);
      const screen = anchored ?? screens[0];
      if (screen) this.setAnchor(defaultAnchor(screen.visibleFrame, this.unitOn(screen)));
      return;
    }
    this.moveToDefault(screens);
  }

  /** `avatar.keepClearOfMain`: while on, the main window is a `dialog` she walks clear of. */
  keepClearOfMain(on: boolean): void {
    this.keepClearOfMainOn = on;
  }

  /** The displays' keys came after her launch took its place without them: she goes to the place they name for her (as
   *  launchPlacement gives it, or the window's), now or at the next hello. `settings` is config.json. */
  placeAgain(settings: Record<string, unknown>): void {
    if (!this.linked) {
      this.placeAtHello = settings;
      return;
    }
    const character = this.o.link.currentCharacter;
    if (character === null) return;
    if (settings.viewport === 'window') return this.placeWindow();
    // launchPlacement's value is `x,y,scale`.
    const [x = NaN, y = NaN, scale = NaN] = (this.launchPlacement(character, settings) ?? '').split(',').map(Number);
    if ([x, y, scale].every(Number.isFinite)) this.o.link.sendSetPlacement({ x, y, scale });
  }

  /** Displays came, went or changed size: the window goes back to its place for the display it is on. */
  screensChanged(): void {
    this.placeWindow();
  }

  private setAnchor(p: { x: number; y: number }): void {
    const c3 = this.o.space.pointToC3(p);
    this.o.link.sendSetPlacement({ x: c3.x, y: c3.y });
  }

  private moveToDefault(screens: ScreenInfo[]): void {
    const frame = this.frame;
    const origin = frame && defaultOrigin(frame, screens, this.unitOn(screens[0]));
    if (!frame || !origin || !this.moveWindow(origin, frame)) return;
    this.recordPosition({ ...origin, w: frame.w, h: frame.h });
  }

  private moveWindow(origin: { x: number; y: number }, size: Rect): boolean {
    const c3 = this.o.space.rectToC3({ ...origin, w: size.w, h: size.h });
    return this.o.link.sendMoveWindow(c3.x, c3.y);
  }

  /** The remembered or default position and display for the window viewport. */
  private placeWindow(): void {
    const frame = this.frame, character = this.o.link.currentCharacter;
    if (!frame || character === null) return;
    this.needsPlacement = false;
    if (this.viewport === 'fullscreen') return;
    const screens = this.o.space.screens();
    const origin = windowTarget(this.files.positions, character, frame, screens, this.key, this.unitOn(screens[0]));
    if (origin) this.moveWindow(origin, frame);
  }

  /** Placement units per point on `screen`; 1 without one. */
  private unitOn(screen: ScreenInfo | undefined): number {
    return screen ? this.o.unitAt(middle(screen.frame)) : 1;
  }

  private recordPosition(frame: Rect): void {
    const character = this.o.link.currentCharacter;
    if (character !== null) this.files.recordPosition(character, frame, this.o.space.screens(), this.key);
  }

  private reset(): void {
    this.frame = this.c3Frame = this.placement = this.body = this.visual = this.head = this.stand = this.viewport = null;
    this.bodyAt = null;
    this.capsules = [];
    this.dragging = false;
    this.keepClear = new KeepClearState();
    this.sources = [];
    this.sourcesAt = -Infinity;
    this.groundRetryAt = null;
  }

  private event(e: LinkEvent): void {
    if (e.kind === 'hello') {
      this.reset();
      this.needsPlacement = true;
      // A new renderer stands her on the bottom until it is told her saved line.
      const character = this.o.link.currentCharacter;
      this.ground = character === null ? null : readGround(this.o.supportDir, character);
      this.sendGround();
      this.linked = true;
      const late = this.placeAtHello;
      this.placeAtHello = null;
      if (late !== null) this.placeAgain(late);
    } else if (e.kind === 'lost') {
      this.linked = false;
      this.reset();
    } else if (e.kind === 'message') {
      this.message(e.message);
    }
  }

  private message(m: C3Message): void {
    switch (m.type) {
      case 'window_frame': {
        const f = m.frame as Record<string, unknown> | undefined;
        if (typeof f !== 'object' || f === null || ![f.x, f.y, f.w, f.h].every(finite)) return;
        if ([f.x, f.y, f.w, f.h].some((v) => Math.abs(v as number) > MAX_COORDINATE)) return;
        this.c3Frame = { x: f.x as number, y: f.y as number, w: f.w as number, h: f.h as number };
        this.frame = this.o.space.rectFromC3(this.c3Frame);
        this.viewport = m.viewport === 'window' || m.viewport === 'fullscreen' ? m.viewport : null;
        if (!this.dragging && this.needsPlacement) this.placeWindow();
        break;
      }
      case 'drag':
        if (m.phase === 'begin') this.dragging = true;
        if (m.phase !== 'end') break;
        this.dragging = false;
        // The last `window_frame` of a drag arrives before its `end`. A fullscreen drag leaves the window in place.
        if (this.frame && this.viewport !== 'fullscreen') this.recordPosition(this.frame);
        break;
      case 'placement': {
        const p = readPlacement(m);
        if ('rejected' in p) return;
        const anchor = this.o.space.pointFromC3(p);
        this.placement = { ...p, ...anchor, displayId: this.o.space.displayFromC3(p.displayId, p) };
        // The size slider shows this scale, so saving it again sends nothing.
        this.scaleSetting = p.scale;
        const character = this.o.link.currentCharacter;
        if (character !== null) {
          const key = this.key(this.placement.displayId);
          if (this.sceneFiles && this.viewport === 'fullscreen') {
            if (key !== null) this.sceneFiles.recordPlacement(character, key, { x: anchor.x, y: anchor.y, scale: p.scale });
          } else this.files.recordReported(this.placement, this.viewport, character, key);
        }
        if (this.viewport === 'fullscreen') this.resizeFoot?.(anchor);
        break;
      }
      case 'character_changed': {
        this.placeWindow();
        // The renderer keeps the last line: a character without a saved one goes back to the bottom.
        const character = this.o.link.currentCharacter;
        const saved = character === null ? null : readGround(this.o.supportDir, character);
        if (saved !== null || this.ground !== null) {
          this.ground = saved ?? 0;
          this.sendGround();
        }
        break;
      }
      case 'hit_capsules': {
        if (!Array.isArray(m.capsules)) return;
        const box = capsuleBounds(m.capsules);
        if (box === null) this.body = null;
        else if (m.space === 'global') this.body = this.o.space.rectFromC3(box);
        else this.body = this.c3Frame && this.o.space.rectFromC3({ ...box, x: box.x + this.c3Frame.x, y: box.y + this.c3Frame.y });
        this.capsules = this.body === null ? [] : this.placedCapsules(m.capsules, m.space === 'global' ? { x: 0, y: 0 } : this.c3Frame!);
        this.bodyAt = this.clock();
        this.visual = null;
        const v = m.visual;
        if (m.space === 'global' && Array.isArray(v) && v.length === 4 && v.every(finite) && v[2] > 0 && v[3] > 0
          && v.every((n) => Math.abs(n as number) <= MAX_COORDINATE)) {
          this.visual = this.o.space.rectFromC3({ x: v[0], y: v[1], w: v[2], h: v[3] });
        }
        const h = m.head;
        this.head = null;
        if (this.body && Array.isArray(h) && h.length === 3 && h.every(finite) && h[2] > 0 && h.every((n) => Math.abs(n as number) <= MAX_COORDINATE)) {
          const origin = m.space === 'global' ? { x: 0, y: 0 } : this.c3Frame!;
          this.head = this.o.space.rectFromC3({ x: h[0] + origin.x - h[2], y: h[1] + origin.y - h[2], w: 2 * h[2], h: 2 * h[2] });
        }
        const st = m.stand;
        this.stand = null;
        if (this.body && Array.isArray(st) && st.length === 4 && st.every(finite) && st[2] > 0 && st[3] > 0
          && st.every((n) => Math.abs(n as number) <= MAX_COORDINATE)) {
          const origin = m.space === 'global' ? { x: 0, y: 0 } : this.c3Frame!;
          this.stand = this.o.space.rectFromC3({ x: st[0] + origin.x, y: st[1] + origin.y, w: st[2], h: st[3] });
        }
        break;
      }
    }
  }

  /** Each capsule's ends as discs of its radius, moved by `origin` and taken into the placement space. */
  private placedCapsules(capsules: unknown[], origin: { x: number; y: number }): Capsule[] {
    const out: Capsule[] = [];
    for (const c of capsules as Record<string, unknown>[]) {
      const a = c?.a, b = c?.b, r = c?.r;
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 2 || b.length !== 2 || !finite(r) || ![...a, ...b].every(finite)) continue;
      const disc = (x: number, y: number) => {
        const q = this.o.space.rectFromC3({ x: x + origin.x - r, y: y + origin.y - r, w: 2 * r, h: 2 * r });
        return { x: q.x + q.w / 2, y: q.y + q.h / 2, r: q.w / 2 };
      };
      const ea = disc(a[0], a[1]), eb = disc(b[0], b[1]);
      out.push({ a: ea, b: eb, r: ea.r });
    }
    return out;
  }

  /** HostLink.avatarHovered's inputs at `mouse` (placement space): the capsule hit, their age on `clock`, and the drag. */
  hoverSample(mouse: { x: number; y: number }, grow = 0): { hit: boolean; age: number | null; dragging: boolean } {
    return { hit: capsuleHit(mouse, this.capsules, grow), age: this.bodyAt === null ? null : this.clock() - this.bodyAt, dragging: this.dragging };
  }

  /** The id of the screen she stands on; null when unknown. */
  currentScreen(): string | null {
    return currentScreen(this.viewport, this.placement?.displayId ?? null, this.frame, this.o.space.screens());
  }

  /** HostLink.avatarBodySample with her last placement and whether she is dragged, on `clock`, for the desktop panels. */
  anchorSample(): { now: number; body: Rect | null; bodyAt: number | null; visual: Rect | null; head: Rect | null;
    placement: AvatarPlacement | null; dragging: boolean } {
    return { now: this.clock(), body: this.body, bodyAt: this.body && this.bodyAt, visual: this.visual, head: this.head,
      placement: this.placement, dragging: this.dragging };
  }

  /** Use screen targets and the main window as keep-clear areas. */
  tick(): void {
    const link = this.o.link;
    const now = this.clock();
    if (this.groundRetryAt !== null && now >= this.groundRetryAt) this.sendGround(true);
    if (!link.capabilities.includes('keep_clear')) return;
    // Give-way only acts in the fullscreen viewport.
    const blocked = this.dragging || link.hidden || this.viewport !== 'fullscreen' || this.o.stayInPlace();
    if (!blocked && now - this.sourcesAt >= SOURCES_READ) {
      this.sourcesAt = now;
      const main = this.keepClearOfMainOn ? this.o.mainWindow() : null;
      this.sources = [...this.o.keepClearSources?.() ?? [], ...(main ? [{ kind: 'dialog' as const, frame: main }] : [])];
    }
    const body = this.stand ?? this.body;
    const out = this.keepClear.update(this.sources, body, this.o.keyIdle(), blocked, now, body ? this.o.unitAt(middle(body)) : 1);
    if (out === null) return;
    if (out === 'drop') {
      link.send({ v: 1, type: 'keep_clear', id: null });
      return;
    }
    this.o.log(`keep_clear id=${out.send.id} kind=${out.send.kind} rects=${out.send.rects.length}`);
    link.send({ v: 1, type: 'keep_clear', id: out.send.id, kind: out.send.kind, rects: out.send.rects.map((r) => this.o.space.rectToC3(r)) });
  }
}
