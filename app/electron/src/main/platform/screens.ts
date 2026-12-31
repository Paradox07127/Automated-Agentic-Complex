// The placement space of src/common/placement.ts (one global space, y up, the main display first) over Electron's
// displays, and the map between it and C3's coordinates. Electron gives DIPs, y down from the primary display's top-left.
// macOS: C3 uses AppKit points, y up from the main display's bottom-left, which is the placement space.
// Windows: C3 uses physical pixels, y down; the placement space is those pixels with y negated.
// Both branches are pure over the `screen` passed in; platform/index.ts picks one by shellPlatform().
import type { Display, Rectangle } from 'electron';
import { boxContains } from '../../common/c3.ts';
import type { Point, Rect, ScreenInfo } from '../../common/placement.ts';
import type { HelperPort } from '../../common/push-to-talk.ts';

/** What this needs of Electron's `screen`; `dipToScreenRect` exists on Windows only. */
export interface ElectronScreen {
  getAllDisplays(): Display[];
  getPrimaryDisplay(): Display;
  dipToScreenRect?(window: null, rect: Rectangle): Rectangle;
  screenToDipRect?(window: null, rect: Rectangle): Rectangle;
}

export interface PlacementSpace {
  /** The connected displays, the main one first. */
  screens(): ScreenInfo[];
  /** An Electron DIP rect, such as a window's bounds. */
  fromDip(r: Rectangle): Rect;
  rectFromC3(r: Rect): Rect;
  rectToC3(r: Rect): Rect;
  pointFromC3(p: Point): Point;
  pointToC3(p: Point): Point;
  /** The Electron screen id of C3 display `id` whose anchor is `at` (C3). macOS: `id`, both are the CGDirectDisplayID.
   *  Windows: efw numbers its monitors 1..N, so the id of the screen under `at`, else of the screen nearest it. */
  displayFromC3(id: number, at: Point): number;
  /** A rect as the helper gives them: y down from the main display's top-left, in points on macOS, in physical pixels on Windows. */
  rectToHelper(r: Rect): Rect;
  /** What state.json names Electron display `id` by, which outlasts a restart: the helper's `stable_key`; null while none is known. */
  displayKey(id: number): string | null;
}

export interface DisplayKey { frame: Rect; key: string }
interface SavedKeys { read(): DisplayKey[]; write(keys: DisplayKey[]): void }

/** Electron's DIPs round a scaled display's pixels. */
const near = (a: Rect, b: Rect) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.w - b.w), Math.abs(a.h - b.h)) <= 2;

/** The helper's `screens.list` `stable_key` of each display (macOS its UUID, Windows its monitor's device path) by its frame
 *  there. `saved` keeps the last answer over a restart. */
export class DisplayKeys {
  private readonly request: HelperPort['request'];
  private readonly log: (line: string) => void;
  private readonly saved: SavedKeys;
  private keys: DisplayKey[] = [];
  /** The displays without a key in the last answer. */
  private unnamed = 0;
  private answered = false;
  private readonly waiting = new Set<() => void>();
  /** ready's `late` while the launch has no answer to go by, until a read answers. */
  private late: (() => void) | null = null;

  constructor(request: HelperPort['request'], log: (line: string) => void, saved: SavedKeys) {
    this.request = request;
    this.log = log;
    this.saved = saved;
  }

  /** The key of the display at `frame` in the helper's last answer; null when none stood there, as right after a display went. */
  at(frame: Rect): string | null {
    return this.keys.find((k) => near(k.frame, frame))?.key ?? null;
  }

  /** Asks the helper again; its last answer stands when it does not answer. */
  async read(): Promise<void> {
    const r = await this.request('screens.list');
    if (!r.ok) {
      this.log(`PLACEMENT screens.list failed code=${r.error.code}: the display keys stay as they were`);
      return;
    }
    const list = r.result.screens;
    const keys = list.flatMap((s) => {
      const f = s.frame;
      if (![f.x, f.y, f.width, f.height].every(Number.isFinite) || !s.stable_key) return [];
      return [{ frame: { x: f.x, y: f.y, w: f.width, h: f.height }, key: s.stable_key }];
    });
    const unnamed = list.length - keys.length;
    if (unnamed !== this.unnamed) this.log(`PLACEMENT ${unnamed} of ${list.length} displays have no stable key`);
    this.unnamed = unnamed;
    // Windows can keep the desktop while all monitor paths are asleep. Let launch proceed, but keep
    // the last identified frames and let the first named answer correct the placement after wake.
    const changed = keys.length > 0 && JSON.stringify(keys) !== JSON.stringify(this.keys);
    if (changed) {
      this.keys = keys;
      this.saved.write(keys);
    }
    this.answered = true;
    for (const done of this.waiting) done();
    if (!keys.length) return;
    const late = this.late;
    this.late = null;
    if (late === null || !changed) return;
    late();
    this.log('PLACEMENT display keys arrived late; placed again');
  }

  /** Whether the displays, now at `frames` (the helper's), have their keys: the saved ones at once when the displays stand as they were
   *  saved, else the helper's, unless `ms` pass first. `late` runs once, at the first read after that answers otherwise. */
  async ready(ms: number, frames: readonly Rect[], late: () => void): Promise<boolean> {
    if (this.answered && this.keys.length) return true;
    const saved = this.saved.read();
    if (saved.length > 0 && saved.length === frames.length && frames.every((f) => saved.some((k) => near(k.frame, f)))) {
      this.keys = saved;
      this.late = late;
      return true;
    }
    if (!this.answered) await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiting.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.waiting.add(done);
    });
    if (!this.keys.length) this.late = late;
    return this.answered;
  }
}

const flip = (r: Rect): Rect => ({ x: r.x, y: -(r.y + r.h), w: r.w, h: r.h });
const flipPoint = (p: Point): Point => ({ x: p.x, y: -p.y });
const rect = (r: Rectangle): Rect => ({ x: r.x, y: r.y, w: r.width, h: r.height });

/** A space without `keys` names no display. */
export function placementSpace(screen: ElectronScreen, platform: 'mac' | 'windows', keys?: DisplayKeys): PlacementSpace {
  const fromDip = platform === 'mac'
    ? (r: Rectangle): Rect => ({ x: r.x, y: screen.getPrimaryDisplay().bounds.height - (r.y + r.height), w: r.width, h: r.height })
    : (r: Rectangle): Rect => flip(rect(screen.dipToScreenRect!(null, r)));
  const same = <T>(v: T) => v;
  const rectToHelper = platform === 'mac' ? (r: Rect) => rect(dipRect(screen, 'mac')(r)) : flip;
  const screens = (): ScreenInfo[] => {
    const primary = screen.getPrimaryDisplay().id;
    const all = screen.getAllDisplays();
    return [...all.filter((d) => d.id === primary), ...all.filter((d) => d.id !== primary)]
      .map((d) => ({ id: d.id, frame: fromDip(d.bounds), visibleFrame: fromDip(d.workArea) }));
  };
  return {
    screens,
    fromDip,
    rectFromC3: platform === 'mac' ? same : flip,
    rectToC3: platform === 'mac' ? same : flip,
    pointFromC3: platform === 'mac' ? same : flipPoint,
    pointToC3: platform === 'mac' ? same : flipPoint,
    displayFromC3: platform === 'mac' ? same
      : (_id, at) => {
        const p = flipPoint(at), all = screens();
        // A negative ground puts the fullscreen anchor below its display's frame.
        const gap = (f: Rect) => Math.hypot(Math.max(f.x - p.x, 0, p.x - (f.x + f.w)), Math.max(f.y - p.y, 0, p.y - (f.y + f.h)));
        return (all.find((s) => boxContains(s.frame, p)) ?? all.reduce((best, s) => (gap(s.frame) < gap(best.frame) ? s : best))).id;
      },
    rectToHelper,
    displayKey: (id) => {
      const s = screens().find((d) => d.id === id);
      return s && keys ? keys.at(rectToHelper(s.frame)) : null;
    },
  };
}

/** `space.screens()` as one array from Electron's last `display-added`, `display-removed` or `display-metrics-changed` to
 *  the next; its holders must not change it. */
export function displayCache(space: PlacementSpace, screen: DisplayEvents): () => ScreenInfo[] {
  let list: ScreenInfo[] | null = null;
  const forget = () => { list = null; };
  screen.on('display-added', forget);
  screen.on('display-removed', forget);
  screen.on('display-metrics-changed', forget);
  return () => (list ??= space.screens());
}

/** What `displayCache` needs of Electron's `screen`. */
interface DisplayEvents {
  on(event: 'display-added', listener: () => void): unknown;
  on(event: 'display-removed', listener: () => void): unknown;
  on(event: 'display-metrics-changed', listener: () => void): unknown;
}

/** `fromDip`'s inverse: the Electron DIP rect, such as a window's bounds, of a placement space rect. */
export function dipRect(screen: ElectronScreen, platform: 'mac' | 'windows'): (r: Rect) => Rectangle {
  if (platform === 'mac') return (r) => ({ x: r.x, y: screen.getPrimaryDisplay().bounds.height - (r.y + r.h), width: r.w, height: r.h });
  return (r) => {
    const f = flip(r);
    return screen.screenToDipRect!(null, { x: f.x, y: f.y, width: f.w, height: f.h });
  };
}

/** Placement units per CSS px (`DIP`) for a placement-space rect `r` via `toDip`. Returns 1 when `r` or its DIP width is non-positive. */
export function placementScale(r: Rect, toDip: (r: Rect) => Rectangle): number {
  const width = toDip(r).width;
  return r.w > 0 && width > 0 ? r.w / width : 1;
}
