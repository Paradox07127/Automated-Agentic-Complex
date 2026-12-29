import { type GroundLine, groundLimits, type ResizeStart, resizeStart } from '../../common/avatar-resize.ts';
import { boxContains, type Capsule, capsuleHit, capsulesBox, capsulesOf, MAX_COORDINATE } from '../../common/c3.ts';
import type { A2cMessage } from '../../common/c3.generated.ts';
import type { AnchorSample } from '../../common/desktop-anchor.ts';
import { KeepClearState, type KeepClearRect } from '../../common/keepclear.ts';
import {
  type AvatarPlacement, defaultAnchor, type DisplayKey, keyedPlace, midX, midY, placementArgument, type Point, type Rect,
  type SavedPlace, type SavedPlaces, type ScreenInfo,
} from '../../common/placement.ts';
import { afterSeconds } from '../../common/sleep.ts';
import type { PlacementSpace } from '../platform/screens.ts';
import type { HostLink, LinkEvent } from '../renderer/link.ts';
import { readGround, readPlaces, saveGround, savePlace } from './store.ts';

export type PlacementLink = Pick<HostLink, 'capabilities' | 'currentCharacter' | 'hidden' | 'on' | 'send' | 'sendSetPlacement'>;

interface PlacerOptions {
  link: PlacementLink;
  supportDir: string;
  space: PlacementSpace;
  stayInPlace(): boolean;
  keyIdle(): number;
  mainWindow(): Rect | null;
  keepClearSources(): KeepClearRect[];
  unitAt(p: Point): number;
  /** Her standing line or its limits may have changed. */
  groundChanged(line: GroundLine | null): void;
  log(line: string): void;
}

/** Seconds, as are the times below. */
const TICK = 0.1;
const SOURCES_READ = 0.25;
/** `busy` is a drag or a switch, `unsupported` no frame yet. */
const GROUND_RETRY = 0.5;
const GROUND_TRIES = 60;
type GroundResult = 'applied' | 'failed' | 'superseded';

const seconds = () => performance.now() / 1000;
/** Finite and within what C3 allows. */
const inReach = (n: readonly number[]): boolean => n.every((v) => Math.abs(v) <= MAX_COORDINATE);
const middle = (r: Rect): Point => ({ x: midX(r), y: midY(r) });

export class AvatarPlacer {
  private readonly o: PlacerOptions;
  private readonly places: SavedPlaces;
  private unsubscribe: (() => void) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private frame: Rect | null = null;
  private c3Frame: Rect | null = null;
  private dragging = false;
  private placement: AvatarPlacement | null = null;
  private body: Rect | null = null;
  private bodyAt: number | null = null;
  private visual: Rect | null = null;
  private head: Rect | null = null;
  /** Keep-clear tests her standing box in place of `body`. */
  private stand: Rect | null = null;
  private capsules: Capsule[] = [];
  private moving = false;
  private keepClear = new KeepClearState();
  private sources: KeepClearRect[] = [];
  private sourcesAt = -Infinity;
  private keepClearOfMainOn = false;
  /** Points; null while none is saved or set. */
  private ground: number | null = null;
  private resizeFoot: ((foot: { x: number; y: number }) => void) | null = null;
  private finishGround: ((result: GroundResult) => void) | null = null;
  /** What the open request sends, again after a `busy`. */
  private line: { scale?: number; ground: number } | null = null;
  private linked = false;
  private placeAtHello = false;
  private readonly key: DisplayKey = (id) => this.o.space.displayKey(id);

  constructor(options: PlacerOptions) {
    this.o = options;
    this.places = readPlaces(options.supportDir);
  }

  start(): void {
    this.unsubscribe ??= this.o.link.on((e) => this.event(e));
    this.syncVisibility();
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.finishGround?.('failed');
    this.stopTimer();
  }

  /** Drop any outstanding request before the hidden renderer quits. */
  syncVisibility(): void {
    if (!this.unsubscribe || !this.o.link.capabilities.includes('keep_clear')) return;
    if (this.o.link.hidden) return this.tick();
    this.timer ??= setInterval(() => this.tick(), TICK * 1000);
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private place(character: string): SavedPlace | undefined {
    const place = this.places[character];
    return place && keyedPlace(place, this.o.space.screens(), this.key);
  }

  /** Her launch place in C3; null when nothing is saved for her or no display is on. */
  private launchPlace(character: string): { x: number; y: number; scale: number } | null {
    const screens = this.o.space.screens();
    const place = this.place(character);
    if (screens.length === 0 || !place) return null;
    const display = screens.find((s) => place.display !== null && this.key(s.id) === place.display) ?? screens[0]!, name = this.key(display.id);
    const p = (name === null ? undefined : place.at[name]) ?? defaultAnchor(display.visibleFrame, this.unitOn(display));
    // After a swap the old global point is on the other display. Keep its offset from the bottom left.
    const from = screens.find((s) => boxContains(s.frame, p));
    const anchor = from && from !== display ? { x: p.x - from.frame.x + display.frame.x, y: p.y - from.frame.y + display.frame.y } : p;
    return { ...this.o.space.pointToC3(anchor), scale: place.scale };
  }

  launchPlacement(character: string): string | null {
    const p = this.launchPlace(character);
    return p && placementArgument(p);
  }

  /** Whether she took the size. */
  setScale(scale: number): Promise<boolean> {
    if (this.finishGround) delete this.line!.scale;
    return new Promise((resolve) => {
      if (!this.o.link.sendSetPlacement({ scale }, (r) => resolve(r.ok))) resolve(false);
    });
  }

  /** `height`: the visible frame's, in points. */
  resizeStart(): (ResizeStart & { ground: number; height: number }) | null {
    const start = resizeStart(this.placement, this.frame, this.o.space.screens(), (p) => this.o.unitAt(p));
    return start && { ...start, ground: this.ground ?? 0, height: start.visible.h / this.o.unitAt(middle(start.visible)) };
  }

  private setLine(ground: number, done?: (result: GroundResult) => void): void {
    this.ground = ground;
    this.sendGround({ ground }, done);
    this.tellGround();
  }

  /** Save her line and wait for the renderer to take it. Null without her figure. */
  setGround(ground: number): Promise<GroundResult> | null {
    const line = this.groundLine();
    if (!line) return null;
    const result = new Promise<GroundResult>((resolve) => this.setLine(Math.min(Math.max(ground, line.min), line.max), resolve));
    this.saveGround();
    return result;
  }

  private groundLine(): GroundLine | null {
    const start = this.resizeStart();
    if (!start) return null;
    const { min, max } = groundLimits(start.height, start.scale);
    return { at: Math.min(Math.max(start.ground, min), max), min, max };
  }

  private tellGround(): void {
    this.o.groundChanged(this.groundLine());
  }

  private saveGround(): void {
    const character = this.o.link.currentCharacter;
    if (character !== null) saveGround(this.o.supportDir, character, this.ground ?? 0);
  }

  /** In one message: of two in a frame the Mac's renderer takes only the newer. */
  resizePreview(scale: number, ground: number): void {
    this.ground = ground;
    this.sendGround({ scale, ground });
    this.tellGround();
  }

  followResize(listener: ((foot: { x: number; y: number }) => void) | null): void {
    this.resizeFoot = listener;
  }

  resizeCommit(scale: number, ground: number): void {
    this.resizePreview(scale, ground);
    this.saveGround();
  }

  private sendGround(line: { scale?: number; ground: number }, done?: (result: GroundResult) => void): void {
    this.finishGround?.('superseded');
    let cancel: (() => void) | undefined, retries = 0;
    const finish = (result: GroundResult) => {
      cancel?.();
      this.finishGround = null;
      done?.(result);
    };
    this.finishGround = finish;
    this.line = line;
    const send = () => {
      const sent = this.o.link.sendSetPlacement(line, (r) => {
        if (this.finishGround !== finish) return;
        if (!r.ok && (r.reason === 'busy' || r.reason === 'unsupported') && retries++ < GROUND_TRIES) {
          cancel = afterSeconds(GROUND_RETRY, send);
        } else finish(r.ok ? 'applied' : 'failed');
      });
      if (!sent) finish('failed');
    };
    send();
  }

  resetPosition(): void {
    const screens = this.o.space.screens();
    const anchored = this.placement && screens.find((s) => s.id === this.placement!.displayId);
    const screen = anchored ?? screens[0];
    if (screen) this.o.link.sendSetPlacement({ ...this.o.space.pointToC3(defaultAnchor(screen.visibleFrame, this.unitOn(screen))) });
  }

  keepClearOfMain(on: boolean): void {
    this.keepClearOfMainOn = on;
  }

  placeAgain(): void {
    if (!this.linked) {
      this.placeAtHello = true;
      return;
    }
    const character = this.o.link.currentCharacter, p = character === null ? null : this.launchPlace(character);
    if (p) this.o.link.sendSetPlacement(p);
  }

  private unitOn(screen: ScreenInfo | undefined): number {
    return screen ? this.o.unitAt(middle(screen.frame)) : 1;
  }

  private reset(): void {
    this.frame = this.c3Frame = this.placement = this.body = this.visual = this.head = this.stand = null;
    this.bodyAt = null;
    this.capsules = [];
    this.dragging = this.moving = false;
    this.keepClear = new KeepClearState();
    this.sources = [];
    this.sourcesAt = -Infinity;
    this.finishGround?.('failed');
    this.tellGround();
  }

  private event(e: LinkEvent): void {
    if (e.kind === 'hello') {
      this.reset();
      // A new renderer stands her on the bottom until it is told her saved line.
      const character = this.o.link.currentCharacter;
      this.ground = character === null ? null : readGround(this.o.supportDir, character);
      if (this.ground !== null) this.sendGround({ ground: this.ground });
      this.linked = true;
      this.syncVisibility();
      const late = this.placeAtHello;
      this.placeAtHello = false;
      if (late) this.placeAgain();
    } else if (e.kind === 'lost') {
      this.linked = false;
      this.reset();
      this.stopTimer();
    } else if (e.kind === 'message') {
      this.message(e.message);
    }
  }

  private message(m: A2cMessage): void {
    switch (m.type) {
      case 'window_frame': {
        const { x, y, w, h } = m.frame;
        if (!inReach([x, y, w, h])) return;
        this.c3Frame = { x, y, w, h };
        this.frame = this.o.space.rectFromC3(this.c3Frame);
        break;
      }
      case 'drag':
        if (m.phase === 'begin') this.dragging = true;
        if (m.phase === 'end') this.dragging = false;
        break;
      case 'placement': {
        const p: AvatarPlacement = { x: m.x, y: m.y, scale: m.scale, displayId: m.display_id };
        const anchor = this.o.space.pointFromC3(p);
        this.placement = { ...p, ...anchor, displayId: this.o.space.displayFromC3(p.displayId, p) };
        const character = this.o.link.currentCharacter;
        if (character !== null) {
          const name = this.key(this.placement.displayId), old = this.place(character);
          savePlace(this.o.supportDir, character, this.places[character] = { display: name ?? old?.display ?? null, scale: p.scale,
            at: { ...old?.at, ...(name !== null && { [name]: { x: anchor.x, y: anchor.y } }) } });
        }
        this.resizeFoot?.(anchor);
        this.tellGround();
        break;
      }
      case 'body_action':
        if (m.kind === 'give_way' && m.window_id === null && m.phase !== 'refused') this.keepClear.walk(m.phase, seconds());
        break;
      case 'character_changed': {
        // The renderer keeps the last line: a character without a saved one goes back to the bottom.
        const character = this.o.link.currentCharacter;
        const saved = character === null ? null : readGround(this.o.supportDir, character);
        if (saved !== null || this.ground !== null) {
          this.setLine(saved ?? 0);
        }
        break;
      }
      case 'moving': this.moving = m.moving; break;
      case 'heartbeat': if (this.bodyAt !== null) this.bodyAt = seconds(); break;
      case 'hit_capsules': {
        const segments = capsulesOf(m), box = capsulesBox(segments);
        const origin = m.space === 'global' ? { x: 0, y: 0 } : this.c3Frame;
        const placed = (x: number, y: number, w: number, h: number) => this.o.space.rectFromC3({ x: x + origin!.x, y: y + origin!.y, w, h });
        this.body = box && origin && placed(box.x, box.y, box.w, box.h);
        this.capsules = this.body === null ? [] : segments.map(({ ax, ay, bx, by, r }) => {
          const a = placed(ax - r, ay - r, 2 * r, 2 * r), b = placed(bx - r, by - r, 2 * r, 2 * r);
          return { ax: midX(a), ay: midY(a), bx: midX(b), by: midY(b), r: a.w / 2 };
        });
        this.bodyAt = seconds();
        const { visual: v, head: h, stand: st } = m;
        this.visual = origin && v && v[2] > 0 && v[3] > 0 && inReach(v) ? placed(...v) : null;
        this.head = this.body && h && h[2] > 0 && inReach(h) ? placed(h[0] - h[2], h[1] - h[2], 2 * h[2], 2 * h[2]) : null;
        this.stand = this.body && st && st[2] > 0 && st[3] > 0 && inReach(st) ? placed(...st) : null;
        break;
      }
    }
  }

  hoverSample(mouse: { x: number; y: number }, grow: number): { hit: boolean; age: number | null; dragging: boolean } {
    return { hit: capsuleHit(mouse, this.capsules, grow), age: this.bodyAt === null ? null : seconds() - this.bodyAt, dragging: this.dragging };
  }

  currentScreen(): string | null {
    const id = this.placement?.displayId;
    return id == null ? null : String(id);
  }

  anchorSample(): AnchorSample {
    return { now: seconds(), body: this.body, stand: this.stand, bodyAt: this.body && this.bodyAt, visual: this.visual, head: this.head,
      moving: this.moving, placement: this.placement, dragging: this.dragging };
  }

  private tick(): void {
    const link = this.o.link;
    const now = seconds();
    if (link.hidden) this.stopTimer();
    const blocked = this.dragging || link.hidden || this.o.stayInPlace();
    if (!blocked && now - this.sourcesAt >= SOURCES_READ) {
      this.sourcesAt = now;
      const main = this.keepClearOfMainOn ? this.o.mainWindow() : null;
      this.sources = [...this.o.keepClearSources(), ...(main ? [{ kind: 'dialog' as const, frame: main }] : [])];
    }
    const body = this.stand ?? this.body;
    const out = this.keepClear.update(this.sources, body, blocked ? 0 : this.o.keyIdle(), blocked, now, body ? this.o.unitAt(middle(body)) : 1);
    if (out === null) return;
    if (out === 'drop') {
      link.send({ v: 1, type: 'keep_clear', id: null });
      return;
    }
    this.o.log(`keep_clear id=${out.send.id} kind=${out.send.kind} rects=${out.send.rects.length}`);
    link.send({ v: 1, type: 'keep_clear', id: out.send.id, kind: out.send.kind, rects: out.send.rects.map((r) => this.o.space.rectToC3(r)) });
  }
}
