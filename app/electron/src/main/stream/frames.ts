// One resident track per selected source. Another consumer never broadens its view.
import { browserState, mayBePrivate, sampleKnown, type AttentionSample, type BlacklistRules, type Rect } from '../../common/attention.ts';
import { contains, extent, overlaps, type MediaReader, type MotionRequest, type Part, type Picture, type SourceTile, type VideoPicture } from '../../common/capture.ts';
import { readGate } from '../../common/capture-rules.ts';
import type { ControlTarget } from '../../common/computer-control.ts';
import type { HelperPort } from '../../common/push-to-talk.ts';
import { decodeWindows } from '../../common/screen-context.ts';
import { sameBounds } from './window-notes.ts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';

export interface DesktopFrame {
  picture: Picture;
  captureMs: number;
  gap?: boolean;
  screens: Rect[];
  bounds: Rect;
  target: { pid: number; windowId: number; bounds: Rect } | null;
  left: { pid: number; window_id: number; bounds: Rect } | null;
}

interface Ports {
  reader: MediaReader;
  displays(): Promise<SourceTile[]>;
  /** Chromium's whole-screen sources (`screen:` ids), which motion picks from. */
  screens(): Promise<SourceTile[]>;
  cursorScreen(): Rect;
  helper: HelperPort;
  blacklist(): BlacklistRules;
  ownPids(): readonly number[];
  /** The shell's dedicated text-free drawing canvas. No other overlay qualifies. */
  drawing(): number | null;
  panelBounds(): Rect | null;
  avatar(): DesktopFrame['target'];
  /** Asks the capture to leave out `windowIds` and returns those of them that every shown picture already leaves out:
   *  no pixel of them to mask. macOS leaves any window out (ScreenCaptureKit); Windows only her player surface (display affinity). */
  uncaptured(windowIds: number[]): number[];
  /** The system leaves her player surface out of every capture, Chromium's tracks too (Windows display affinity). */
  avatarExcluded(): boolean;
  paused(): boolean;
  front(): AttentionSample | null;
  // The panel may briefly take focus while the user types their request.
  panelFocused(): boolean;
}

/** The focus probe's answer when the helper answers and there is no lock or secure input; null otherwise. */
async function guardSample(helper: Ports['helper']): Promise<Record<string, unknown> | null> {
  const check = await sampleKnown(() => helper.request('attention.sample', { signals_only: true, include_media: false, guard_focus: true }))
    .catch(() => null);
  return check?.ok && check.result.locked === false && check.result.secure_input === false ? check.result : null;
}

/** The focus probe never asks for the content of a field. Treat an old or unavailable helper as unknown. */
export async function focusClear(helper: Ports['helper']): Promise<boolean> {
  return (await guardSample(helper))?.focus_clear === true;
}

/** While the panel holds the focus: no lock or secure input, and the focused element is in one of `own`. Never reads a field. */
export async function barFocusSafe(helper: Ports['helper'], own: readonly number[]): Promise<boolean> {
  const [check, focused] = await Promise.all([guardSample(helper), helper.request('ax.focused', {}).catch(() => null)]);
  if (check === null || !focused?.ok) return false;
  const focus = asObject(focused.result.focus);
  // The app (macOS only) and its focused element are two reads: the focus can move between them.
  const pids = [focused.result.app_pid, focus?.pid].filter(pid => pid !== undefined);
  return focus !== null && pids.length > 0 && pids.every(pid => typeof pid === 'number' && own.includes(pid));
}

/** The side of the square left masked at each corner of a visible window in front of a refused one, in points. */
const CORNER = 16;

/** `r` without `cut`: at most four rects. */
function minus(r: Rect, cut: Rect): Rect[] {
  if (!overlaps(r, cut)) return [r];
  const top = Math.max(r.y, cut.y), bottom = Math.min(r.y + r.height, cut.y + cut.height), out: Rect[] = [];
  if (cut.y > r.y) out.push({ ...r, height: cut.y - r.y });
  if (r.y + r.height > bottom) out.push({ ...r, y: bottom, height: r.y + r.height - bottom });
  if (cut.x > r.x) out.push({ x: r.x, y: top, width: cut.x - r.x, height: bottom - top });
  if (r.x + r.width > cut.x + cut.width) out.push({ x: cut.x + cut.width, y: top, width: r.x + r.width - cut.x - cut.width, height: bottom - top });
  return out;
}

interface Snapshot {
  /** Taken while the panel held the focus, under `barFocusSafe` in place of `focusClear`. */
  panel: boolean;
  page: string | null;
  /** What the picture is painted over with: the parts of the refused windows that show and are not left out. */
  masks: Rect[];
  /** Each refused window whole, left out or not: a crop or a draft source next to one is refused. */
  whole: Rect[];
  blocked: Rect[];
  allowed: Rect[] | undefined;
  target: DesktopFrame['target'];
  windows: Listed;
  source: DesktopFrame['left'];
  /** The front browser window's tab; null unless the rules let the window show, so a refused one is read again each time. */
  tab: FrontTab | null;
}
interface FrontTab { app: string | null; windowId: number; title: string; state: ReturnType<typeof browserState> }
type Listed = (ReturnType<typeof decodeWindows>[number] & { opaque: boolean })[];

/** `windows.list`'s windows, each `opaque` only when the helper gives its alpha as 1. */
function listWindows(result: Parameters<typeof decodeWindows>[0]): Listed {
  const alpha = new Map(result.windows.map(w => [w.window_id, w.alpha]));
  return decodeWindows(result).map(w => ({ ...w, opaque: alpha.get(w.windowId) === 1 }));
}

/** The listed windows but the canvas `drawing` and her surface, and her surface when the renderer confirms this exact window. */
function apart(p: Ports, listed: Listed, drawing: number | null) {
  const surface = p.avatar(), own = p.ownPids();
  const avatar = surface && own.includes(surface.pid) && surface.bounds.width > 0 && surface.bounds.height > 0 &&
    Object.values(surface.bounds).every(Number.isFinite) &&
    listed.some(w => w.pid === surface.pid && w.windowId === surface.windowId && overlaps(w.bounds, surface.bounds))
    ? surface : null;
  // The renderer owns a transparent viewport as large as its display. Use the figure's visual extent only
  // when the connected renderer confirms this exact window. Other windows from that process stay masked.
  const windows = listed.filter(w => (w.pid !== process.pid || w.windowId !== drawing)
    && (!avatar || w.pid !== avatar.pid || w.windowId !== avatar.windowId));
  return { windows, avatar };
}

/** Our panel, and her figure unless `avatar` is null. */
function ownMasks(p: Ports, avatar: DesktopFrame['target']): Rect[] {
  const masks: Rect[] = [], panel = p.panelBounds();
  if (panel) masks.push(panel);
  if (avatar) {
    // Quantize outwards so that subpixel changes in her pose do not force an upload on every refresh.
    const b = avatar.bounds, cell = 32;
    const x = Math.floor(b.x / cell) * cell, y = Math.floor(b.y / cell) * cell;
    masks.push({ x, y, width: Math.ceil((b.x + b.width) / cell) * cell - x, height: Math.ceil((b.y + b.height) / cell) * cell - y });
  }
  return masks;
}

/** What shows of `windows[i]`, one of the `refused` indexes. */
function showing(windows: Listed, i: number, refused: number[]): Rect[] {
  // A visible window in front hides it, except in its corners, which may be rounded and show what is behind.
  // One the helper does not give as wholly opaque (alpha 1) may show it through and hides nothing.
  let shows = [windows[i].bounds];
  for (const [j, { bounds: v, opaque }] of windows.slice(0, i).entries()) {
    if (!opaque || refused.includes(j) || v.width <= 2 * CORNER || v.height <= 2 * CORNER) continue;
    for (const cut of [{ ...v, x: v.x + CORNER, width: v.width - 2 * CORNER }, { ...v, y: v.y + CORNER, height: v.height - 2 * CORNER }]) {
      shows = shows.flatMap(r => minus(r, cut));
    }
  }
  return shows;
}

/** `known`: an earlier answer, used in place of a new read while the same window with the same title is in front. A read
 *  can start a process. */
async function snapshot(p: Ports, retained: DesktopFrame['target'] = null, known: FrontTab | null = null, retryCanvas = true): Promise<Snapshot> {
  // Paused before the titled window list is read; checked again after it.
  if (p.paused()) throw new Error('paused');
  const canvas = p.drawing(), barFocused = p.panelFocused();
  const [list, signals] = await Promise.all([
    p.helper.request('windows.list', { include_titles: true }),
    barFocused ? barFocusSafe(p.helper, p.ownPids()) : focusClear(p.helper),
  ]);
  const sample = p.front();
  // The panel took or gave back the focus during the reads: neither check answers for now; the caller reads again.
  if (barFocused !== p.panelFocused()) throw Object.assign(new Error('paused'), { refocused: true });
  if (!sample || p.paused() || sample.locked || sample.asleep || sample.secureInput || !signals || !list.ok) throw new Error('paused');
  const listed = listWindows(list.result);
  if (!listed.length || listed.length !== list.result.windows.length) throw new Error('paused');
  const drawing = p.drawing(), own = p.ownPids();
  // Closing the click overlay can race the window list. Never exempt a stale window id,
  // and never use that mismatched list to decide that the left document disappeared.
  if (retryCanvas && canvas !== drawing) return snapshot(p, retained, known, false);
  const { windows, avatar } = apart(p, listed, drawing);
  const front = sample.front;
  const frontTitle = windows.find(w => w.pid === front?.pid && w.windowId === front.windowId)?.title;
  const reuse = known && known.app === front?.bundleId && known.windowId === front.windowId && known.title === frontTitle;
  const tab = reuse ? known.state : front?.bundleId && mayBePrivate(front.bundleId)
    ? browserState(front.bundleId, await p.helper.request('browser.front_tab', { app_id: front.bundleId }), front.windowId)
    : { host: null, incognito: false };
  const rules = p.blacklist(), blocked: Rect[] = [], visible: Rect[] = [], refused: number[] = [];
  let target: DesktopFrame['target'] = null;
  for (const [i, w] of windows.entries()) {
    const focused = w.windowId === front?.windowId && w.pid === front.pid;
    const gate = readGate({ window: { windowId: w.windowId, pid: w.pid, app: w.appName, title: w.title,
      bundleId: w.appId, exe: w.exe, urlHost: focused ? tab.host : null }, secureInput: false,
      incognito: focused ? tab.incognito : mayBePrivate(w.appId) ? null : false },
    { purpose: 'live', rules, ownPids: own, screenOff: false, paused: false, redact: false });
    if (gate.refusal || (!w.appId && !w.appName)) {
      refused.push(i);
      if (!own.includes(w.pid)) blocked.push(w.bounds);
    } else {
      visible.push(w.bounds);
      if (focused || (retained?.pid === w.pid && retained.windowId === w.windowId && p.panelFocused())) target = { pid: w.pid, windowId: w.windowId, bounds: w.bounds };
    }
  }
  const leftOut = p.uncaptured([...avatar ? [avatar.windowId] : [], ...refused.map(i => windows[i].windowId)]);
  const masks = ownMasks(p, avatar && !leftOut.includes(avatar.windowId) ? avatar : null), whole = [...masks];
  for (const i of refused) {
    whole.push(windows[i].bounds);
    if (!leftOut.includes(windows[i].windowId)) masks.push(...showing(windows, i, refused));
  }
  // A possible source is local metadata only. A title read still needs an explicit copy request,
  // a fresh control authorization and an unambiguous document to the left of the destination.
  const right = target?.bounds;
  const left = right ? windows.filter((w, i) => visible.includes(w.bounds)
    && w.bounds.x + w.bounds.width <= right.x
    && w.bounds.y < right.y + right.height && right.y < w.bounds.y + w.bounds.height
    && !windows.slice(0, i).some(above => overlaps(above.bounds, w.bounds))
    && !whole.some(mask => overlaps(mask, w.bounds))) : [];
  const source = left.length === 1 ? { pid: left[0].pid, window_id: left[0].windowId, bounds: left[0].bounds } : null;
  // This key never leaves the shell. A changed tab must retire the old view even in the same browser window.
  const page = front && mayBePrivate(front.bundleId) ? JSON.stringify([tab.host, front.title, frontTitle]) : null;
  const kept = page !== null && target !== null && target.windowId === front!.windowId && frontTitle
    ? { app: front!.bundleId, windowId: target.windowId, title: frontTitle, state: tab } : null;
  return { panel: barFocused, masks, whole, blocked, allowed: rules.mode === 'allow' ? visible : undefined, target, windows, source, page, tab: kept };
}

/** What whole-screen motion paints over: her figure, our panel and what shows of our windows, or she would follow herself. */
async function motionMasks(p: Ports): Promise<Rect[]> {
  const list = await p.helper.request('windows.list', {});
  if (!list.ok) throw new Error('capture_failed');
  const { windows, avatar } = apart(p, listWindows(list.result), p.drawing()), own = p.ownPids();
  const refused = windows.flatMap((w, i) => own.includes(w.pid) ? [i] : []);
  return [...ownMasks(p, p.avatarExcluded() ? null : avatar), ...refused.flatMap(i => showing(windows, i, refused))];
}

/** The longer side of a picture for the body model, which reads the person at 288 px. */
const MOTION_SIDE = 640;
/** The most pictures read for one while what the masks hide keeps moving. */
const MOTION_READS = 5;

const WINDOW_SOURCE = /^window:(\d+)(?::|$)/;

function motionWindowId(id: string): number | null {
  const m = WINDOW_SOURCE.exec(id);
  return m && Number(m[1]);
}

/** The titles of her own windows on both systems: the main window and her figure, and the desktop panels' page. */
const OWN_TITLES = new Set(['Agentic Complex', 'Agentic Complex Stack']);

/** `sources` in their order without the app's own windows: those whose window number is in `own` (`getMediaSourceId`'s and
 *  her figure's), and any the numbers miss that bear one of her windows' titles. */
export function withoutOwnWindows<T extends { id: string; name: string }>(sources: readonly T[], own: readonly string[]): T[] {
  const ids = new Set(own.map(motionWindowId));
  return sources.filter(s => {
    const n = motionWindowId(s.id);
    return n === null || (!ids.has(n) && !OWN_TITLES.has(s.name));
  });
}

/** `tile`: only what shows on it counts. */
function viewKey(id: string, s: Snapshot, tile?: Rect) {
  const on = (rects?: Rect[]) => tile ? rects?.filter(r => overlaps(r, tile)) : rects;
  // The companion's bubbles are masked on each read. Moving one must never cancel her own reply.
  return JSON.stringify([id, s.target, on(s.blocked), on(s.allowed), s.source, s.page]);
}

export class FrameHub {
  private readonly p: Ports;
  private desktop: { tiles: SourceTile[]; fps: number; epoch: number } | null = null;
  /** `time`: of the last picture, on the clock of MotionPicture.time; `at`: when it was drawn. */
  private motion: { id: string; stream: string; at: number; time: number; tile: SourceTile | null } | null = null;
  private windowTrack: number | null = null;
  private windowGeneration = 0;
  private epoch = 0;
  private opening = Promise.resolve();
  private command = 0;
  private focus: DesktopFrame['target'] = null;

  constructor(p: Ports) { this.p = p; }

  private sync(): Promise<void> {
    const serial = ++this.command;
    if (!this.motion && !this.desktop && !this.windowTrack) {
      this.p.reader.dispose();
      this.opening = Promise.resolve();
      return this.opening;
    }
    this.opening = this.opening.catch(() => {}).then(async () => {
      if (serial !== this.command) return;
      await this.p.reader.sources(this.desktop?.tiles.map(t => t.id) ?? [], this.desktop?.fps ?? 30, this.desktop?.epoch ?? this.windowTrack,
        this.motion?.id ?? null);
    });
    return this.opening;
  }

  /** Keep the isolated decoder alive for the helper's window, without opening a display track. */
  windowVideo() {
    const ticket = this.windowTrack = --this.windowGeneration;
    const ready = this.sync();
    void ready.catch(() => {});
    return {
      image: async (picture: VideoPicture) => {
        await ready;
        await this.opening;
        if (this.windowTrack !== ticket) return null;
        const result = await this.p.reader.read(picture);
        return this.windowTrack === ticket ? result : null;
      },
      close: () => {
        if (this.windowTrack !== ticket) return;
        this.windowTrack = null;
        void this.sync().catch(() => {});
      },
    };
  }

  /** `oneDisplay`: only the display under the pointer, at full size; the pointer settling on another one changes the view. */
  share(fps: number, side: number, send: (frame: DesktopFrame) => Promise<void>, failed: (reason: string) => void,
    video = false, oneDisplay = false): () => void {
    const epoch = ++this.epoch;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const current = () => epoch === this.epoch;
    const stop = () => {
      if (!current()) return;
      this.epoch++;
      clearTimeout(timer);
      this.focus = null;
      this.desktop = null;
      void this.sync().catch(() => {});
    };
    const run = async () => {
      const tiles = await this.p.displays();
      if (!current()) return;
      if (!tiles.length) throw new Error('capture_failed');
      const under = () => {
        const screen = this.p.cursorScreen();
        return tiles.find(t => t.bounds.x === screen.x && t.bounds.y === screen.y);
      };
      let active = under() ?? tiles[0];
      // One display opens only its own track.
      const open = () => {
        this.desktop = { tiles: oneDisplay ? [active] : tiles, fps, epoch };
        return this.sync();
      };
      await open();
      let last = '', covered = '', force = true, gap = false;
      let canvas = this.p.drawing();
      let tab: FrontTab | null = null;
      const desktopSnapshot = async (known: FrontTab | null) => {
        const view = await snapshot(this.p, this.focus, known).catch((e: unknown) => {
          if (e instanceof Error && e.message === 'paused' && !this.p.paused() &&
              (this.p.panelFocused() || (e as { refocused?: boolean }).refocused)) return null;
          throw e;
        });
        if (!view || view.panel !== this.p.panelFocused()) return null;
        const previous = canvas;
        canvas = this.p.drawing();
        // The compositor can list the old surface after destroy(). Discard that list and
        // sample again next frame. An old id never grants a window permission to be captured.
        if (previous && canvas !== previous && view.windows.some(w => w.pid === process.pid && w.windowId === previous)) {
          await new Promise(resolve => setTimeout(resolve, Math.ceil(1000 / fps)));
          if (current()) return snapshot(this.p, this.focus, known);
        }
        return view;
      };
      const schedule = (delay: number) => {
        if (current()) timer = setTimeout(() => void tick().catch(error), delay);
      };
      const retryAfterPanel = () => {
        // Never reuse an image taken while the user was interacting with our own panel.
        gap = force = true;
        schedule(Math.ceil(1000 / fps));
      };
      const tick = async () => {
        if (!current()) return;
        const start = performance.now();
        active = under() ?? active;
        if (oneDisplay && this.desktop?.tiles[0] !== active) {
          await open();
          if (!current()) return;
          force = true;
        }
        const ordered = oneDisplay ? [active] : [active, ...tiles.filter(t => t !== active)];
        const bounds = extent(ordered.map(s => s.bounds));
        const before = await desktopSnapshot(tab);
        if (!current()) return;
        if (!before) { retryAfterPanel(); return; }
        tab = before.tab;
        const shown = oneDisplay ? active.bounds : undefined;
        const key = viewKey(active.id, before, shown), masks = JSON.stringify(before.masks);
        if (last && key !== last) {
          failed('view_changed');
          force = true;
          last = '';
        }
        const picture = await this.p.reader.read({ tiles: ordered, crop: null, masks: before.masks, allowed: before.allowed,
          side, video, generation: epoch, purpose: 'desktop', force: force || key !== last || masks !== covered });
        if (!current()) return;
        if (picture) {
          // Whether this picture leaves the shell is decided on a tab read after it was taken.
          const after = await desktopSnapshot(null);
          if (!current()) return;
          tab = after?.tab ?? null;
          if (!after || after.panel !== before.panel) { retryAfterPanel(); return; }
          const cursor = this.p.cursorScreen();
          if (key !== viewKey(active.id, after, shown) || this.p.paused() || (!this.p.panelFocused() &&
              (active.bounds.x !== cursor.x || active.bounds.y !== cursor.y))) {
            force = true;
            last = '';
            this.focus = null;
            failed('view_changed');
          } else if (masks !== JSON.stringify(after.masks)) {
            // A covered frame is not proof that the target underneath stayed unchanged.
            gap = force = true;
          } else {
            this.focus = after.target;
            last = key;
            covered = masks;
            const left = after.source && ordered.some(tile => contains(tile.bounds, after.source!.bounds)) ? after.source : null;
            await send({ picture, gap, captureMs: performance.now() - start, screens: ordered.map(t => t.bounds), bounds, target: this.focus, left });
            gap = force = false;
          }
        }
        // The source controls cadence. Never queue a second capture behind an upload.
        schedule(Math.max(0, Math.ceil(1000 / fps) - (performance.now() - start)));
      };
      await tick();
    };
    const error = (e: unknown) => {
      if (!current()) return;
      stop();
      failed(e instanceof Error ? e.message : 'capture_failed');
    };
    void run().catch(error);
    return stop;
  }

  /** The live-mocap sources offered: all but our own windows, and none while observation is paused or the screen locked. */
  async filterMotionSources<T extends { id: string }>(sources: readonly T[]): Promise<T[]> {
    if (this.closed()) return [];
    const list = await this.p.helper.request('windows.list', {});
    if (!list.ok || this.closed()) return [];
    const pids = this.p.ownPids(), own = decodeWindows(list.result).filter(w => pids.includes(w.pid)).map(w => w.windowId);
    return sources.filter(s => !own.includes(motionWindowId(s.id) ?? -1));
  }

  /** Observation is paused or the screen locked. */
  private closed() {
    const front = this.p.front();
    return this.p.paused() || !!front?.locked || !!front?.asleep;
  }

  async startMotion(stream: string, id: string) {
    if (this.closed()) throw new Error('paused');
    const ticket = { id, stream, at: 0, time: 0, tile: null as SourceTile | null };
    this.motion = ticket;
    try {
      // A display change ends motion (screensChanged), so the screen found now stays its tile.
      if (motionWindowId(id) === null) {
        ticket.tile = (await this.p.screens()).find(s => s.id === id) ?? null;
        if (!ticket.tile) throw new Error('stream_ended');
      }
      await this.sync();
      if (this.motion !== ticket) throw new Error('stream_ended');
    } catch (error) {
      this.stopMotion(stream);
      throw error;
    }
  }

  stopMotion(stream?: string) {
    if (!this.motion || (stream && this.motion.stream !== stream)) return;
    this.motion = null;
    void this.sync().catch(() => {});
  }

  /** The followed window's next picture, or only its `part`, and the seconds since the one before. */
  async motionFrame(stream: string, part: Part) {
    const { jpeg, at, time } = await this.motionPicture(stream, { motion: part, side: MOTION_SIDE });
    const ticket = this.motion!;
    // A still window gives the same frame again: the time since is then that between the two readings.
    const passed = !ticket.at ? 1000 / 30 : time > ticket.time ? time - ticket.time : at - ticket.at;
    ticket.time = ticket.at && time <= ticket.time ? ticket.time + passed : time;
    ticket.at = at;
    return { jpeg, at, dt: passed / 1000 };
  }

  /** The whole of the window's last picture, for the page. */
  async motionPreview(stream: string) {
    return (await this.motionPicture(stream, { motion: [0, 0, 1, 1], side: 512, again: true })).jpeg;
  }

  private async motionPicture(stream: string, request: Pick<MotionRequest, 'motion' | 'side' | 'again'>) {
    const ticket = this.motion;
    if (!ticket || ticket.stream !== stream) throw new Error('stream_ended');
    const sample = this.p.front();
    if (sample?.locked || sample?.asleep) {
      this.stopMotion(stream);
      throw new Error('stream_ended');
    }
    if (this.p.paused()) throw new Error('paused');
    // Another consumer that came or went while the track was opening has it opened again; that one's failure is its own.
    await this.opening.catch(() => {});
    const tile = ticket.tile?.bounds;
    const shown = async () => tile ? (await motionMasks(this.p)).filter(r => overlaps(r, tile)) : [];
    let masks = await shown();
    for (let read = 1; ; read++) {
      if (ticket !== this.motion) throw new Error('stream_ended');
      if (this.p.paused()) throw new Error('paused');
      const picture = await this.p.reader.motion({ ...request, masks, bounds: tile ?? null });
      if (ticket !== this.motion || this.p.paused()) throw new Error('stream_ended');
      if (!tile) return picture;
      // What the masks hide may have moved before the frame was taken: a picture is kept only when its masks covered it
      // both before and after; else the next is drawn under the masks of now, and from the third on under all seen.
      const now = await shown();
      if (ticket !== this.motion || this.p.paused()) throw new Error('stream_ended');
      if (now.every(r => masks.reduce((rest, m) => rest.flatMap(x => minus(x, m)), [r]).length === 0)) return picture;
      if (request.again) throw new Error('capture_failed');
      // None goes out this time; the caller may ask again.
      if (read === MOTION_READS) throw new Error('motion_unsettled');
      masks = read === 1 ? now : [...masks, ...now];
    }
  }

  // Only reuse a desktop track for a completely visible foreground window. A covered,
  // unshared or spanning window requires the native single-window observation instead.
  async control(target: ControlTarget): Promise<string | null> {
    const view = this.desktop;
    const tile = view?.tiles.find(t => contains(t.bounds, target.frame));
    if (!view || !tile || this.p.paused()) return null;
    const valid = (s: Snapshot) => {
      const index = s.windows.findIndex(w => w.windowId === target.windowId && w.pid === target.pid);
      return this.desktop === view && view.epoch === this.epoch && index >= 0 && s.target?.windowId === target.windowId
        && s.target.pid === target.pid && sameBounds(s.target.bounds, target.frame)
        && !s.windows.slice(0, index).some(w => overlaps(w.bounds, target.frame))
        && !s.whole.some(b => overlaps(b, target.frame));
    };
    try {
      if (!valid(await snapshot(this.p))) return null;
      const shot = await this.p.reader.read({ tiles: [tile], crop: target.frame, masks: [], side: 2560,
        purpose: 'control', generation: view.epoch });
      return shot && shot.data.length <= 4 * 1024 * 1024 && valid(await snapshot(this.p)) ? shot.data : null;
    } catch { return null; }
  }
}
