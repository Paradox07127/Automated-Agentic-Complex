// One resident track per selected source. Another consumer never broadens its view.
import { browserOf, mayBePrivate, pageOwner, sampleKnown, type AttentionSample, type BlacklistRules, type Rect, type Tab, type WindowApp, windowTab } from '../../common/attention.ts';
import { contains, overlaps, type Mask, type MediaReader, type MotionRequest, type Part, type Picture, PUSHED_FEED, sameBounds, type SourceTile } from '../../common/capture.ts';
import { readGate } from '../../common/capture-rules.ts';
import type { ControlTarget } from '../../common/computer-control.ts';
import type { HelperPort } from '../../common/push-to-talk.ts';
import { decodeWindows } from '../../common/screen-context.ts';
import { slip } from '../log.ts';

export interface DesktopFrame {
  picture: Picture;
  screens: Rect[];
  /** Local only, for matching actions to the visible front window. */
  front: Tab & { pid: number; windowId: number; bounds: Rect; title: string | null } | null;
  masks: Mask[];
  target: { pid: number; windowId: number; bounds: Rect } | null;
  /** The large view is the display the model chose. */
  chosen: boolean;
}

export interface ShareOptions {
  /** Pixels of a picture's long side at most. */
  side: number;
  /** As RenderRequest's. */
  patches?: number;
  /** Only the front window shows, not whole displays. */
  only: boolean;
  /** The bounds of the display the model chose as the large view; null: the one under the pointer. */
  chosen(): Rect | null;
  /** A request runs: pictures come faster and the large view stays. */
  busy(): boolean;
}

export interface Share {
  stop(): void;
  /** The next picture is read now. */
  refresh(): void;
  beforeInput(): void;
  afterInput(): void;
}

/** Pictures read a second from a display's track at most. */
const TRACK_FPS = 10;
/** Between two pictures while a request runs, and while the session waits for one. */
const BUSY_MS = 100, IDLE_MS = 500;
/** This many changes in a row are looked at as they come; a screen that never rests gets one look each BUSY_MS or IDLE_MS. */
const AT_ONCE = 5;
/** Longer than a change on the screen takes to arrive here, three frames as for a track. */
const PUSH_LAG_MS = 3000 / TRACK_FPS;
/** A still screen gives no other picture, and a busy computer gives it late: without one for this long after an input, the last one is
 *  the screen as it is. Agentd waits 1 s for it (FRESH_WAIT in turn.py), upload included. */
const STILL_MS = 800;
/** Longer than the capture takes to leave out a window that has just opened. One that it cannot leave out stays masked. */
const LEAVE_OUT_MS = 1000;
/** Seconds the attention sample tells of the lock when it cannot be read: one comes every 2 s, a little late. */
const SAMPLE_FRESH_S = 2.5;

interface Ports {
  /** drawn: called after each picture a display pushed can be read, with the display's id and when it was captured. */
  reader: MediaReader & { stopDesktop?(): void; refresh?(): void; steady?(): number; drawn?: ((id: string, at: number) => void) | null };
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
  panelWindow(): number | null;
  avatar(): DesktopFrame['target'];
  /** Asks the capture to leave out `windowIds` and returns those of them that every shown picture already leaves out:
   *  no pixel of them to mask. macOS leaves any window out (ScreenCaptureKit); Windows only her player surface (display affinity). */
  uncaptured(windowIds: number[], shown: number[]): number[];
  /** The system leaves her player surface out of every capture, Chromium's tracks too (Windows display affinity). */
  avatarExcluded(): boolean;
  /** The screen begins or ends to be shared with her. */
  sharing(on: boolean): void;
  /** Motion capture is not to read the screen: agentd's screen intake is paused. */
  paused(): boolean;
  /** She is hidden: nothing is shared. */
  hidden(): boolean;
  front(): AttentionSample | null;
  // The panel may briefly take focus while the user types their request.
  panelFocused(): boolean;
}

/** Whether the keyboard has a place that is known to be no password field, with no lock or secure input. A focus that could not
 *  be read, as in a browser whose accessibility tree is not built, counts. */
export async function focusClear(helper: Ports['helper']): Promise<boolean> {
  const check = await sampleKnown(() => helper.request('attention.sample', { signals_only: true, include_media: false, guard_focus: true }))
    .catch(() => null);
  return !!check?.ok && check.result.locked === false && check.result.secure_input === false && check.result.focus_clear !== false;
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
  /** Why the front window does not show; '' when it does, is ours, or is not the app looked for. */
  refusal: string;
  /** Taken while the panel held the focus. */
  panel: boolean;
  /** The last sample has the panel in front, also for a moment after its focus ended: the window behind it is not known. */
  behindPanel: boolean;
  page: string | null;
  /** What the picture is painted over with: the parts of the refused windows that show and are not left out. */
  masks: Mask[];
  /** Each refused window whole, left out or not: a crop next to one is refused. */
  whole: Rect[];
  /** A picture from before the view changed may show what the user excluded, or with `only` another window. */
  exposed: boolean;
  allowed: Rect[] | undefined;
  /** The refused windows; empty when the front window shows alone, where a menu that opens is no other view. A browser
   *  behind is not among them: its page may be read at any time, and that is no other view. */
  blocked: Rect[];
  target: DesktopFrame['target'];
  front: DesktopFrame['front'];
  windows: Listed;
  /** The windows that may show, by id. */
  shown: number[];
  /** The browser windows that show, by id. */
  pages: ReadonlySet<number>;
}
type Listed = (ReturnType<typeof decodeWindows>[number] & {
  opaque: boolean; app: boolean;
  /** The id of the window it belongs to, as the system says; null when it says of none. */
  belongsTo: number | null;
})[];

/** `windows.list`'s windows, `app` unless it is the system's or floats, and `opaque` only for an app's with an alpha of 1: a
 *  see-through sheet that floats, as the character's, has that alpha too. */
function listWindows(result: Parameters<typeof decodeWindows>[0]): Listed {
  const raw = new Map(result.windows.map(w => [w.window_id, w]));
  return decodeWindows(result).map(w => {
    const { alpha, layer, belongs_to } = raw.get(w.windowId) ?? {}, app = layer === 0;
    return { ...w, opaque: app && alpha === 1, app, belongsTo: belongs_to ?? null };
  });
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

/** Our panel and her figure, each unless it is null. */
function ownMasks(panel: Mask | null, avatar: DesktopFrame['target']): Mask[] {
  const masks: Mask[] = [];
  if (panel) masks.push(panel);
  if (avatar) {
    // Quantize outwards so that subpixel changes in her pose do not force an upload on every refresh.
    const b = avatar.bounds, cell = 32;
    const x = Math.floor(b.x / cell) * cell, y = Math.floor(b.y / cell) * cell;
    masks.push({ windowId: avatar.windowId, x, y, width: Math.ceil((b.x + b.width) / cell) * cell - x, height: Math.ceil((b.y + b.height) / cell) * cell - y });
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

/** `windows[i]` over the window `of` is a part of it: the system says that it belongs to it, itself or through others that do, or it is
 *  of the same app and has no title, as a menu. Any other titled one may be another document. */
function partOf(windows: Listed, i: number, of: Listed[number]): boolean {
  const w = windows[i];
  if (!overlaps(w.bounds, of.bounds)) return false;
  if (!w.title && w.pid === of.pid) return true;
  const passed = new Set<number>();
  for (let id = w.belongsTo; id !== null && !passed.has(id); id = windows.find(v => v.windowId === id)?.belongsTo ?? null) {
    if (id === of.windowId) return true;
    passed.add(id);
  }
  return false;
}

/** The points `a` and `b` share. */
function area(a: Rect, b: Rect) {
  return Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
    Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
}

/** What the browser windows show. An answer serves while its window keeps its title: a read can start a process. */
class Pages {
  private readonly helper: HelperPort;
  private readonly known = new Map<number, { title: string; tab: Tab }>();

  constructor(helper: HelperPort) { this.helper = helper; }

  get(w: Listed[number]): Tab | null {
    const kept = this.known.get(w.windowId);
    return kept?.title === w.title ? kept.tab : null;
  }

  async read(w: Listed[number], app: WindowApp): Promise<Tab> {
    const tab = await windowTab(this.helper, app, w.windowId);
    if (w.title) this.known.set(w.windowId, { title: w.title, tab });
    return tab;
  }

  forget(windowId: number): void { this.known.delete(windowId); }
  clear(): void { this.known.clear(); }
}

interface Look {
  /** What it is for goes on; once it does not, no page is read and no capture moved. */
  current(): boolean;
  retained?: DesktopFrame['target'];
  pages: Pages;
  /** The browser windows a picture just taken shows: each is read anew, and no other one is read or shown. */
  shown?: ReadonlySet<number>;
  only?: boolean;
  /** The display the target is on; without it the target is the front window, or the one behind while that is ours. */
  on?: Rect | null;
}

async function snapshot(p: Ports, look: Look, retryCanvas = true): Promise<Snapshot> {
  const { current, retained, pages, shown: taken, only, on } = look;
  // Hidden before the titled window list is read; checked again after it.
  if (p.hidden()) throw new Error('paused');
  const canvas = p.drawing(), barFocused = p.panelFocused();
  const [list, lock] = await Promise.all([
    p.helper.request('windows.list', { include_titles: true }),
    // One window shows by being in front, and the last sample may still name the one before.
    p.helper.request('attention.sample', { signals_only: !only, include_media: false }),
  ]);
  const sample = p.front();
  // The panel took or gave back the focus during the reads: which window is in front is not known for now; the caller reads again.
  if (barFocused !== p.panelFocused()) throw Object.assign(new Error('paused'), { refocused: true });
  const locked = lock.ok ? lock.result.locked : !!sample && Date.now() / 1000 - sample.ts > SAMPLE_FRESH_S;
  if (!current() || !sample || p.hidden() || sample.locked || sample.asleep || locked || !list.ok || only && !lock.ok) throw new Error('paused');
  const listed = listWindows(list.result);
  if (!listed.length || listed.length !== list.result.windows.length) throw new Error('paused');
  const drawing = p.drawing(), own = p.ownPids();
  // Closing the click overlay can race the window list. Never exempt a stale window id,
  // and never use that mismatched list to decide that a window disappeared.
  if (retryCanvas && canvas !== drawing) return snapshot(p, look, false);
  const { windows, avatar } = apart(p, listed, drawing);
  const now = only && lock.ok ? lock.result.front : null;
  const front = only ? now && { pid: now.pid, windowId: now.window?.window_id ?? null, bundleId: now.app_id } : sample.front;
  const owners = windows.map((_, i) => pageOwner(windows, i));
  // A browser's list or bubble in front is no other view than the page it belongs to.
  const at = owners[windows.findIndex(w => w.pid === front?.pid && w.windowId === front.windowId)] ?? -1;
  const behind = !on && front?.pid != null && own.includes(front.pid);
  const bar = p.panelWindow();
  /** Sharing one window, a click on the bar brings no other one. */
  const stays = !!only && behind && bar !== null && front?.windowId === bar;
  const most = (w: Listed[number]) => behind || !!on && 2 * area(w.bounds, on) >= area(w.bounds, w.bounds);
  const top = windows.findIndex(w => w.app && most(w) && !own.includes(w.pid));
  // The windows that may be the target.
  const waited = windows.map((w, i) => i === at || i === top ||
    w.windowId === retained?.windowId && w.pid === retained.pid && (!!on || behind || barFocused));
  const apps = windows.map((w, i) => ({ appId: w.appId ?? (i === at ? front!.bundleId : null), exe: w.exe }));
  const browsers = apps.map(a => browserOf(a) != null);
  /** Whether a browser window behind can show at all. */
  const inView = (w: Listed[number], i: number) => only ? i < at && partOf(windows, i, windows[at])
    : !windows.slice(0, i).some(v => v.opaque && contains(v.bounds, w.bounds));
  const rules = p.blacklist(), unasked: Tab = { host: null, incognito: null };
  // Only the user's excluded sites need a page. Null: a window that does not show, which stays hidden unread.
  const read = await Promise.all(windows.map((w, i): Tab | null | Promise<Tab> => {
    if (owners[i] !== i || !browsers[i] || !rules.domains.length) return unasked;
    if (taken) return taken.has(w.windowId) ? pages.read(w, apps[i]) : null;
    if (!waited[i] && !windows.some((v, j) => owners[j] === i && inView(v, j))) return null;
    return pages.get(w) ?? pages.read(w, apps[i]);
  }));
  if (!current()) throw new Error('paused');
  const tabs = owners.map(i => read[i]);
  const blocked: Rect[] = [], visible: Rect[] = [], refused: number[] = [], shows = new Set<number>();
  // `page` never leaves the shell. A changed tab must retire the old view even in the same browser window.
  let sharedFront: DesktopFrame['front'] = null;
  let target: DesktopFrame['target'] = null, page: string | null = null, refusal = '';
  for (const [i, w] of windows.entries()) {
    const focused = i === at, tab = tabs[i], settled = !browsers[i] || waited[i];
    const denied = tab === null ? 'browser_unknown' : readGate({ window: { windowId: w.windowId, pid: w.pid, app: w.appName, title: windows[owners[i]].title,
      bundleId: apps[i].appId, exe: w.exe, urlHost: tab.host }, secureInput: false, incognito: tab.incognito },
    { purpose: 'live', rules, ownPids: own, screenOff: false, paused: false });
    if (denied || tab === null) {
      refused.push(i);
      if (own.includes(w.pid)) continue;
      if (settled) blocked.push(w.bounds);
      // The page may change under the same title.
      if (waited[i]) pages.forget(w.windowId);
      if (focused) refusal = denied!;
    } else {
      if (focused) sharedFront = { ...tab, pid: w.pid, windowId: w.windowId, bounds: w.bounds, title: w.title };
      visible.push(w.bounds);
      if (browsers[i]) shows.add(w.windowId);
      const kept = retained?.pid === w.pid && retained.windowId === w.windowId;
      // On the chosen display, or behind a window of ours: the front window, else the one worked on, else the topmost.
      if (on || behind ? (w.app || focused) && most(w) && (target ? focused || kept && target.windowId !== windows[at]?.windowId : kept || !stays)
        : focused || kept && p.panelFocused()) {
        target = { pid: w.pid, windowId: w.windowId, bounds: w.bounds };
        page = mayBePrivate(w.appId, w.exe) ? JSON.stringify([tab.host, w.title]) : null;
      }
    }
  }
  const closed = refused.map(i => windows[i].bounds);
  if (only) {
    // The front window alone, with the parts of it that lie over it.
    const under = windows.findIndex(w => w.windowId === target?.windowId && w.pid === target.pid);
    const shown = windows.flatMap((_, i) => !refused.includes(i) &&
      (i === under || i < under && partOf(windows, i, windows[under])) ? [i] : []);
    visible.splice(0, visible.length, ...shown.map(i => windows[i].bounds));
    refused.splice(0, refused.length, ...windows.flatMap((w, i) => !shown.includes(i) && visible.some(v => overlaps(w.bounds, v)) ? [i] : []));
    blocked.length = 0;
  }
  const panel = p.panelBounds();
  const may = windows.flatMap((w, i) => refused.includes(i) ? [] : [w.windowId]);
  const leftOut = p.uncaptured([...avatar ? [avatar.windowId] : [], ...bar === null ? [] : [bar], ...refused.map(i => windows[i].windowId)], may);
  const barGone = bar !== null && leftOut.includes(bar);
  const masks = ownMasks(barGone || !panel ? null : { ...panel, windowId: bar ?? undefined }, avatar && !leftOut.includes(avatar.windowId) ? avatar : null);
  const whole = [...masks, ...barGone && panel ? [panel] : [], ...closed];
  for (const i of refused) {
    const { windowId } = windows[i];
    if (!leftOut.includes(windowId)) masks.push(...showing(windows, i, refused).map(r => ({ ...r, windowId })));
  }
  const exposed = !!only || page !== null && rules.domains.length > 0
    || refused.some(i => !own.includes(windows[i].pid) && !leftOut.includes(windows[i].windowId));
  const behindPanel = !target && bar !== null && front?.windowId === bar;
  return { panel: barFocused, behindPanel, exposed, masks, whole, allowed: only ? visible : undefined,
    blocked, refusal, target, windows, shown: may, page, pages: shows,
    front: only && target?.windowId !== sharedFront?.windowId ? null : sharedFront };
}

/** What whole-screen motion paints over: her figure, our panel and what shows of our windows, or she would follow herself. */
async function motionMasks(p: Ports): Promise<Rect[]> {
  const list = await p.helper.request('windows.list', {});
  if (!list.ok) throw new Error('capture_failed');
  const { windows, avatar } = apart(p, listWindows(list.result), p.drawing()), own = p.ownPids();
  const refused = windows.flatMap((w, i) => own.includes(w.pid) ? [i] : []);
  return [...ownMasks(p.panelBounds(), p.avatarExcluded() ? null : avatar), ...refused.flatMap(i => showing(windows, i, refused))];
}

/** The longer side of a picture for the body model, which reads the person at 288 px. */
const MOTION_SIDE = 640;
/** Milliseconds between the pictures of a video that a display drawn 60 times a second shows for two and three of its frames by turns. */
const UNEVEN_VIDEOS = [1000 / 24, 1000 / 25];
/** The most, in ms, that such a display is late by: one frame, and the clock's error. */
const DISPLAY_LATE = 18;
/** The pictures by which such a video is told from others. */
const EVENED_OVER = 16;
/** The most pictures read for one while what the masks hide keeps moving. */
const MOTION_READS = 5;

/** The last of the times `shown`, in ms, of a video's pictures on the display, or when it was due if the video is one of UNEVEN_VIDEOS. */
function evened(shown: number[]): number {
  const last = shown.at(-1)!;
  if (shown.length < EVENED_OVER) return last;
  for (const period of UNEVEN_VIDEOS) {
    const late = shown.map(time => time - last - Math.round((time - last) / period) * period);
    if (Math.max(...late) - Math.min(...late) <= DISPLAY_LATE) return last + late.reduce((sum, ms) => sum + ms) / late.length;
  }
  return last;
}

const WINDOW_SOURCE = /^window:(\d+)(?::|$)/;

export function sourceWindowId(id: string): number | null {
  const m = WINDOW_SOURCE.exec(id);
  return m && Number(m[1]);
}

function viewKey(id: string, s: Snapshot) {
  // The companion's bubbles are masked on each read. Moving one must never cancel her own reply.
  return JSON.stringify([id, s.target, s.blocked, s.page]);
}

export class FrameHub {
  private readonly p: Ports;
  private desktop: { tiles: SourceTile[]; epoch: number } | null = null;
  /** `shown`: when the last pictures were, on the clock of MotionPicture.time; `time`: what was told of the last; `at`: when it was drawn. */
  private motion: { id: string; stream: string; at: number; time: number; shown: number[]; tile: SourceTile | null } | null = null;
  private epoch = 0;
  private opening = Promise.resolve();
  private command = 0;
  private focus: DesktopFrame['target'] = null;
  private only = false;
  /** Called with the process whose window came to the front. */
  private fronted: ((pid: number) => void) | null = null;
  /** The display the model chose. */
  private aside: Rect | null = null;

  constructor(p: Ports) { this.p = p; }

  /** A helper event; `workspace.changed` is read. */
  event(name: string, data: Record<string, unknown>): void {
    if (name === 'workspace.changed' && data.reason === 'front_app' && typeof data.front_pid === 'number') this.fronted?.(data.front_pid);
  }

  /** Waits for a later call's sources too, whose failure is that one's own. */
  private async sync(): Promise<void> {
    const serial = ++this.command;
    if (!this.motion && !this.desktop) {
      this.p.reader.dispose();
      this.opening = Promise.resolve();
      return;
    }
    this.opening = this.opening.catch(() => {}).then(async () => {
      if (serial !== this.command) return;
      await this.p.reader.sources(this.desktop?.tiles.map(t => t.id) ?? [], TRACK_FPS, this.desktop?.epoch ?? null,
        this.motion?.id ?? null);
    });
    let opening = this.opening;
    await opening;
    while (opening !== this.opening) await (opening = this.opening).catch(() => {});
  }

  /** The display under the pointer comes first at full size and the others beside it; the pointer settling on another one
   *  changes the view while no request runs. With `only`, one window on its display and black around it. */
  share(o: ShareOptions, send: (frame: DesktopFrame) => Promise<boolean>, failed: (reason: string) => void): Share {
    const epoch = ++this.epoch;
    this.only = o.only;
    this.p.sharing(true);
    let timer: ReturnType<typeof setTimeout> | undefined, next: (() => void) | null = null;
    /** `drawn`: the change is on the screen already, and only its picture is still to come. */
    let input: { at: number; drawn?: boolean } | null = null, came = false, seen = '';
    /** When the last picture of each display was captured. */
    const pushed = new Map<string, number>();
    const pace = () => o.busy() ? BUSY_MS : IDLE_MS;
    /** `stirred`: the screen has changed since the last look. `spent`: the time up to which one look each `pace` makes up for those that
     *  changes have had. */
    let stirred = false, spent = 0;
    const spare = (now: number) => spent - now <= (AT_ONCE - 1) * pace();
    const due = () => stirred && spare(performance.now());
    const changed = this.p.reader.changed = () => {
      stirred = true;
      if (due()) next?.();
    };
    // The picture that shows an input is read as soon as it is here.
    const drawn = this.p.reader.drawn = (id: string, at: number) => {
      pushed.set(id, at);
      if (!input || input.at === Infinity) return;
      if (next) next();
      else came = true;
    };
    const current = () => epoch === this.epoch;
    const stop = () => {
      if (!current()) return;
      this.epoch++;
      this.p.sharing(false);
      clearTimeout(timer);
      if (this.p.reader.drawn === drawn) this.p.reader.drawn = null;
      if (this.p.reader.changed === changed) this.p.reader.changed = null;
      this.focus = this.aside = null;
      this.only = false;
      this.fronted = null;
      this.desktop = null;
      // Motion keeps the page alive, but a native share must not wait behind its own first frame.
      if (this.motion) this.p.reader.stopDesktop?.();
      void this.sync().catch(slip);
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
      const open = (shown: SourceTile[]) => {
        this.desktop = { tiles: shown, epoch };
        return this.sync();
      };
      let last = '', covered = '', force = true, refused = '', picked = 'null', sent = false;
      let canvas = this.p.drawing(), hidden: number | null = null, exposed = o.only;
      /** The next picture is to be from now on, if the last view or this one is exposed or one between them may have been. */
      let restarted = o.only;
      /** When the picture that the last look found stale was pushed, and the one a new picture was last asked for. */
      let still = -1, renewed = -1;
      /** The process whose window the last look had as the target. */
      let facing: number | undefined;
      /** The other processes that came to the front since then. */
      const visitors = new Set<number>();
      // One can come and go between two looks, with a picture taken while it was there.
      this.fronted = pid => {
        if (pid === facing || this.p.ownPids().includes(pid)) return;
        restarted = true;
        visitors.add(pid);
      };
      const excludes = () => {
        const { bundles, names, domains, titles } = this.p.blacklist();
        return bundles.size + names.size + domains.length + titles.length > 0;
      };
      /** A visitor may have shown an excluded window that `view` no longer lists. Without rules for sites or titles, an app with a
       *  window that may show has none. */
      const passed = (view: Snapshot) => {
        const { domains, titles } = this.p.blacklist(), whole = domains.length + titles.length === 0;
        return excludes() && [...visitors].some(pid => !(whole
          && (pid === view.target?.pid || view.windows.some(w => w.pid === pid && view.shown.includes(w.windowId)))));
      };
      /** Nothing of the last view counts for the next picture. */
      const restart = () => {
        last = '';
        force = restarted = true;
      };
      const pages = new Pages(this.p.helper);
      const desktopSnapshot = async (shown?: ReadonlySet<number>) => {
        const read = () => snapshot(this.p, { current, retained: this.focus, pages, shown, only: o.only, on: this.aside });
        const view = await read().catch((e: unknown) => {
          if (e instanceof Error && e.message === 'paused' && !this.p.hidden() &&
              (this.p.panelFocused() || (e as { refocused?: boolean }).refocused)) return null;
          throw e;
        });
        if (!view || view.panel !== this.p.panelFocused()) return null;
        if (view.behindPanel) {
          // The last picture stands while the window it was taken of is there.
          if (this.focus && !view.windows.some(w => w.windowId === this.focus!.windowId)) {
            this.focus = null;
            lost('');
          }
          return null;
        }
        const previous = canvas;
        canvas = this.p.drawing();
        // The compositor can list the old surface after destroy(). Discard that list and
        // sample again next frame. An old id never grants a window permission to be captured.
        if (previous && canvas !== previous && view.windows.some(w => w.pid === process.pid && w.windowId === previous)) {
          await new Promise(resolve => setTimeout(resolve, BUSY_MS));
          if (current()) return read();
        }
        return view;
      };
      const schedule = (delay: number) => {
        if (!current()) return;
        next = () => {
          clearTimeout(timer);
          next = null;
          void tick().catch(error);
        };
        timer = setTimeout(next, came || due() ? 0 : delay);
      };
      const lost = (reason: string) => {
        if (reason && reason !== refused) failed(reason);
        else if (last) failed('view_changed');
        restart();
        refused = reason;
      };
      const retryAfterPanel = () => {
        // Never reuse an image taken while the user was interacting with our own panel.
        force = true;
        schedule(BUSY_MS);
      };
      const tick = async () => {
        if (!current()) return;
        came = false;
        const start = performance.now(), wait = () => schedule(Math.max(0, pace() - (performance.now() - start)));
        if (stirred) spent = Math.max(spent, start) + pace();
        stirred = false;
        const chosen = o.chosen(), wanted = chosen && tiles.find(t => sameBounds(t.bounds, chosen));
        if (JSON.stringify(chosen) !== picked) {
          // agentd asked for this change and dropped the old view itself.
          picked = JSON.stringify(chosen);
          this.focus = null;
          sent = false;
          restart();
        }
        this.aside = wanted?.bounds ?? null;
        if (!o.only) active = wanted ?? ((o.busy() && sent ? null : under()) ?? active);
        let before;
        try { before = await desktopSnapshot(); } catch (e) {
          if (!(e instanceof Error) || e.message !== 'paused') throw e;
          if (!current()) return;
          lost('paused');
          return wait();
        }
        if (!current()) return;
        if (!before) return retryAfterPanel();
        if (o.only) {
          const box = before.target?.bounds;
          if (!box) {
            lost(before.refusal && 'blocked:' + before.refusal);
            return wait();
          }
          const holds = (t: SourceTile) => area(t.bounds, box);
          const holder = tiles.reduce((best, t) => holds(t) > holds(best) ? t : best);
          if (holder !== active || this.desktop?.tiles[0] !== holder) {
            active = holder;
            await open([active]);
            if (!current()) return;
            force = true;
          }
        }
        const { target } = before;
        facing = target?.pid;
        hidden = target && before.masks.some(m => contains(m, target.bounds)) ? hidden ?? start : null;
        if (hidden !== null && start - hidden < LEAVE_OUT_MS) return schedule(BUSY_MS);
        refused = '';
        const ordered = o.only ? [active] : [active, ...tiles.filter(t => t !== active)];
        const key = viewKey(active.id, before), masks = JSON.stringify([before.masks, before.allowed]);
        if (last && key !== last) {
          failed('view_changed');
          restart();
        }
        if (opened !== null && key !== opened) restarted = true;
        opened = null;
        // A picture taken before the view changed can hold what is hidden now.
        if (restarted && (exposed || before.exposed || passed(before)) && input?.at !== Infinity) input = { at: Date.now(), drawn: !input || input.drawn };
        exposed = before.exposed;
        restarted = false;
        visitors.clear();
        // Watching costs the media page a comparison: none while a change would bring no look sooner.
        const watch = spare(start);
        const pending = input, asked = Date.now(), steady = this.p.reader.steady?.() ?? 0, newest = pushed.get(active.id) ?? 0;
        const picture = await this.p.reader.read({ tiles: ordered, crop: null, masks: before.masks, allowed: before.allowed, shown: before.shown,
          side: o.side, patches: o.patches, generation: epoch, purpose: 'desktop', force: !!pending || force || key !== last || masks !== covered,
          watch: watch && !pending });
        if (!current()) return;
        // Told before this picture was drawn: it shows that change. One that nobody watched for counts at the next look.
        stirred = !watch && !!picture;
        // Cut to the last area as well, and the screen draws no other by itself: one more is asked for, once.
        const stays = !!picture?.stale && newest === still;
        still = picture?.stale ? newest : -1;
        if (stays && newest !== renewed) {
          renewed = newest;
          this.p.reader.refresh?.();
          return schedule(BUSY_MS);
        }
        if (picture && pending === input) {
          // A track gives the time its picture is read, not when it was taken.
          // A display can push one more picture after an input before the app has drawn what the input did.
          const pushes = active.id.startsWith(PUSHED_FEED), same = picture.data === seen;
          const lag = !pending?.drawn && (same || pushes && newest < (pending?.at ?? 0)) ? STILL_MS : PUSH_LAG_MS;
          if (pending && (pushes ? same ? 0 : picture.at : asked - lag) < pending.at) {
            const left = Math.max(pending.at + lag, steady + PUSH_LAG_MS) - asked;
            if (left > 0) return schedule(Math.min(left, BUSY_MS));
            // One that came during this read may show the input.
            if (newest < pending.at && (pushed.get(active.id) ?? 0) > newest) return schedule(0);
            picture.at = asked;
          }
          // Whether this picture leaves the shell is decided on a tab read after it was taken.
          let after;
          try { after = await desktopSnapshot(before.pages); } catch (e) {
            if (!(e instanceof Error) || e.message !== 'paused') throw e;
            if (!current()) return;
            lost('paused');
            return wait();
          }
          if (!current()) return;
          if (!after || after.panel !== before.panel) {
            pages.clear();
            return retryAfterPanel();
          }
          facing = after.target?.pid;
          if (key !== viewKey(active.id, after) || this.p.hidden()) {
            restart();
            this.focus = null;
            failed('view_changed');
          } else if (restarted && (exposed || after.exposed || passed(after)) || masks !== JSON.stringify([after.masks, after.allowed]) || JSON.stringify(o.chosen()) !== picked) {
            force = true;
          } else {
            if (pending !== input) return wait();
            this.focus = after.target;
            last = key;
            covered = masks;
            const posted = await send({ picture, screens: ordered.map(t => t.bounds), target: this.focus, chosen: !!wanted,
              front: after.front, masks: after.masks });
            if (posted) seen = picture.data;
            if (posted && input === pending) input = null;
            force = false;
            sent = true;
          }
        }
        // The source controls cadence. Never queue a second capture behind an upload.
        wait();
      };
      // The first picture can be from before the first look, and show an excluded window where it no longer is.
      let opened: string | null = null;
      if (!o.only) {
        const view = await desktopSnapshot().catch(() => null);
        if (!current()) return;
        opened = view ? viewKey(active.id, view) : '';
        exposed = view ? view.exposed : excludes();
      }
      await open(o.only ? [active] : tiles);
      await tick();
    };
    const error = (e: unknown) => {
      if (!current()) return;
      stop();
      failed(e instanceof Error ? e.message : 'capture_failed');
    };
    void run().catch(error);
    return { stop, refresh: () => next?.(), beforeInput: () => { input = { at: Infinity }; }, afterInput: () => { input = { at: Date.now() }; } };
  }

  /** The live-mocap sources offered: all but our own windows (source ids in `own`, or of one of our processes), and none
   *  while observation is paused or the screen locked. */
  async filterMotionSources<T extends { id: string }>(sources: readonly T[], own: readonly string[]): Promise<T[]> {
    if (this.closed()) return [];
    const list = await this.p.helper.request('windows.list', {});
    if (!list.ok || this.closed()) return [];
    const pids = this.p.ownPids();
    const ours = new Set([...own.map(sourceWindowId), ...decodeWindows(list.result).filter(w => pids.includes(w.pid)).map(w => w.windowId)]);
    return sources.filter(s => {
      const n = sourceWindowId(s.id);
      return n === null || !ours.has(n);
    });
  }

  /** Observation is paused or the screen locked. */
  closed(): boolean {
    const front = this.p.front();
    return this.p.paused() || !!front?.locked || !!front?.asleep;
  }

  async startMotion(stream: string, id: string) {
    if (this.closed()) throw new Error('paused');
    const ticket = { id, stream, at: 0, time: 0, shown: [], tile: null as SourceTile | null };
    this.motion = ticket;
    try {
      // A display change ends motion (screensChanged), so the screen found now stays its tile.
      if (sourceWindowId(id) === null) {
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
    void this.sync().catch(slip);
  }

  /** The followed window's next picture, or only its `part`, its `time` and the seconds since the one before; with `whole`, all of it too. */
  async motionFrame(stream: string, part: Part, whole = false) {
    const { at, time: captured, ...pictures } = await this.motionPicture(stream, { motion: part, side: MOTION_SIDE, whole });
    const ticket = this.motion!;
    if (!ticket.shown.length || captured > ticket.shown.at(-1)!) ticket.shown = [...ticket.shown.slice(1 - EVENED_OVER), captured];
    const time = evened(ticket.shown);
    // A still window gives the same frame again: the time since is then that between the two readings.
    const passed = !ticket.at ? 1000 / 30 : time > ticket.time ? time - ticket.time : Math.max(1, at - ticket.at);
    ticket.time = ticket.at && time <= ticket.time ? ticket.time + passed : time;
    ticket.at = at;
    return { ...pictures, at, time: ticket.time / 1000, dt: passed / 1000 };
  }

  private async motionPicture(stream: string, request: Pick<MotionRequest, 'motion' | 'side' | 'whole'>) {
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
    const current = () => this.desktop === view && view?.epoch === this.epoch, look = { current, only: this.only, on: this.aside, retained: this.focus,
      pages: new Pages(this.p.helper), shown: new Set([target.windowId]) };
    if (!view || !tile || this.p.hidden()) return null;
    const valid = (s: Snapshot) => {
      const index = s.windows.findIndex(w => w.windowId === target.windowId && w.pid === target.pid);
      return current() && index >= 0 && s.target?.windowId === target.windowId
        && s.target.pid === target.pid && sameBounds(s.target.bounds, target.frame)
        && !s.windows.slice(0, index).some(w => overlaps(w.bounds, target.frame))
        && !s.whole.some(b => overlaps(b, target.frame));
    };
    try {
      const before = await snapshot(this.p, look);
      if (!valid(before)) return null;
      const shot = await this.p.reader.read({ tiles: [tile], crop: target.frame, masks: [], shown: before.shown, side: 2560,
        purpose: 'control', generation: view.epoch });
      return shot && shot.data.length <= 4 * 1024 * 1024 && valid(await snapshot(this.p, look)) ? shot.data : null;
    } catch (e) {
      slip(e);
      return null;
    }
  }
}
