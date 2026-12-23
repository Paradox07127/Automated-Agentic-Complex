// Desktop surfaces from the platform helper: each link tick reads `windows.list` (and `screens.list` when the displays are
// not known) at the rules' pace, sends `surfaces` / `surface` / `covered` / `pass_through` / `window_play` through the link,
// and answers `track_surface`, `untrack_surface` and `attach`. `workspace.watch` events ask for a fresh read. What she does
// among the windows is agentd's: the source posts what it observes (`POST /behavior/window_scene`) and applies the reply.
import {
  applyDecision, dragPhase, type Her, pointedWindows, readDecision, restDecision, restWindowPose, SCENE, sceneKey, sceneWindows,
  visibleShare, type WindowChange, type WindowDecision, type WindowPose, type WindowScene,
} from '../../common/window-scene.ts';
import type { AttentionSample, HelperY } from '../../common/attention.ts';
import {
  type Box, type Capsule, boxContains, boxGrow, boxIntersection, boxUnion, capsulesBox, capsulesOf, CURSOR, MAX_COORDINATE,
} from '../../common/c3.ts';
import type { HelperAnswer, HelperPort } from '../../common/push-to-talk.ts';
import {
  COVER, CoverState, DesktopSurfaces, DOCK_WINDOW_ID, firstInteractive, nearCapsules, PassThroughCache, readHitChain, readScreens, readWindows,
  type SurfaceInput, type SurfaceMessage, type SurfaceScreen, type SurfaceUpdate, type SurfaceWindow, SurfaceTracking, TRACKING,
} from '../../common/surfaces.ts';
import type { LinkEvent, SurfaceTrackEvent } from '../renderer/link.ts';
import type { WorkspaceWatch } from '../helper/workspace.ts';
import type { HelperOp } from '../../common/ops.generated.ts';

/** The link's tick. */
const TICK_MS = 1000 / 60;

/** What the source uses of HostLink. */
export interface SurfaceLink {
  readonly hello: { pid: number } | null;
  /** The avatar's hello capabilities. */
  readonly capabilities: string[];
  readonly hidden: boolean;
  on(listener: (e: LinkEvent) => void): () => void;
  sendSurfaces(seq: number, windows: SurfaceWindow[]): boolean;
  sendSurface(s: SurfaceUpdate): boolean;
  sendCovered(w: { window_id: number; generation: number; frame: Box } | null): boolean;
  sendPassThrough(rects: Box[]): boolean;
  sendWindowPlay(pose: WindowPose): boolean;
  /** Where `cursor.hit` stays false. */
  setHitExclusions(rects: { above: Box[]; passThrough: Box[] }): boolean;
  /** The next cursor sample goes out even if the pointer stood still. */
  cursorMoved(): void;
}

export interface SurfacePorts {
  helper: HelperPort;
  /** Shared `workspace.watch` broadcaster. */
  workspace: WorkspaceWatch;
  link: SurfaceLink;
  /** The pointer in C3 global points. */
  cursor(): { x: number; y: number };
  /** This shell's processes, whose windows never count. */
  ownPids(): readonly number[];
  /** Locked or asleep (HostLink setSystemPaused). */
  systemPaused(): boolean;
  pointerDown(): boolean;
  /** Where the press that is down began, in C3 global points; null while no button is down. */
  press(): { x: number; y: number } | null;
  /** agentd's `POST /behavior/window_scene`; status 0 when agentd could not be reached. */
  windowScene?(seq: number, scene: WindowScene | null): Promise<{ status: number; body: unknown }>;
  /** The helper's CG y → C3's (`helperYFor`). */
  helperY: HelperY;
  /** Monotonic milliseconds. */
  now(): number;
  /** Runs `fn` every `ms` until the returned function is called. */
  every(ms: number, fn: () => void): () => void;
  log(line: string): void;
}

/** HostLink.Connection's surface fields, for one handshaken renderer. */
class Connection {
  readonly avatarPid: number;
  /** Set at hello when she lists `surfaces`. */
  readonly tracking: SurfaceTracking | null;
  readonly tracks = new Set<string>();
  readAt = -Infinity;
  readRequested = true;
  readRevision = 0;
  input: SurfaceInput | null = null;
  /** `input` without the avatar's windows, built once per read. */
  full: { of: SurfaceInput; input: SurfaceInput } | null = null;
  /** The last scene and pose built and the parts each was built from: the same parts build them again. */
  built: { from: unknown[]; scene: WindowScene; key: string } | null = null;
  posed: { from: unknown[]; pose: WindowPose } | null = null;
  inputRevision = 0;
  inputFresh = false;
  readonly cover = new CoverState();
  /** Window ids and generations over every read of this connection, for the snapshot, the scene and `covered`. */
  readonly coverSurfaces = new DesktopSurfaces();
  coveredWindow: { window_id: number; generation: number; frame: Box } | null = null;
  /** The press `pressedWindow` last saw (a new object per press), the window it began on and whether that window has moved
   *  since: then it is in the user's hand until the press ends. */
  press: { x: number; y: number } | null = null;
  pressedId: number | null = null;
  pressMoved = false;
  readonly passThrough = new PassThroughCache();
  passSent: Box[] = [];
  capsules: Capsule[] = [];
  capsulesGlobal = false;
  frame: Box | null = null;
  dragging = false;
  displayId: number | null = null;
  visual: Box | null = null;
  stand: Box | null = null;
  playPose: WindowPose = restWindowPose;
  /** Dropped since the last scene that went out. */
  dropped = false;
  pointer: { x: number; y: number } | null = null;
  geometryUntil = 0;
  pendingPush: { id: number; generation: number; pid: number; bounds: Box; direction: number; handY: number; due: number } | null = null;
  /** agentd's latest reply. */
  decision: WindowDecision = restDecision;
  /** By window id, the changes of the reads since the last scene that went out. */
  readonly changes = new Map<number, WindowChange>();
  /** The last scene was not null: a read's changes count. */
  observed = false;
  /** The display or the character changed: the next scene is null, so agentd starts over. */
  restart = false;
  /** When agentd asked to look again, and that a read for it is due. */
  recheckAt = Infinity;
  recheckDue = false;
  constructor(avatarPid: number, surfaces: boolean) {
    this.avatarPid = avatarPid;
    this.tracking = surfaces ? new SurfaceTracking(this.coverSurfaces) : null;
  }
}

/** On a window's title band: 32 pt from its top or bottom line, whichever is up. */
const onTitleBand = (r: Box, p: { x: number; y: number }) =>
  p.x >= r.x && p.x <= r.x + r.w && Math.min(Math.abs(p.y - r.y), Math.abs(p.y - r.y - r.h)) < 32;

/** On a window's title band or within 8 pt of a side. */
const onFrame = (r: Box, p: { x: number; y: number }) =>
  onTitleBand(r, p)
  || (p.y >= r.y && p.y <= r.y + r.h && Math.min(Math.abs(p.x - r.x), Math.abs(p.x - r.x - r.w)) < 8);

const sameParts = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((v, i) => v === b[i]);

export class SurfaceSource {
  private readonly ports: SurfacePorts;
  private conn: Connection | null = null;
  private running = false;
  private reading = false;
  private probing = false;
  /** The displays and the primary's height, read again after a `screens` change, and with a read `snapshotInterval` after the
   *  last: a Dock hidden or a taskbar moved changes no display. */
  private screens: { screens: SurfaceScreen[]; mainHeight: number } | null = null;
  private screensAt = -Infinity;
  /** The front app from `workspace.watch` and `workspace.changed`. */
  private frontPid: number | null = null;
  /** The watch gave the front app: the attention sample's front no longer sets `frontPid`. */
  private frontWatched = false;
  /** `workspace.watch` answered; after a restart the supervisor asks for it again. */
  private workspaceWatched = false;
  private failed: string | null = null;
  private readonly stops: (() => void)[] = [];
  private stopTick: (() => void) | null = null;
  private frontKey: string | null = null;
  /** `POST /behavior/window_scene`: one in flight; a newer scene replaces the one waiting, except a null, which goes out
   *  first. The seq increases within this process. */
  private sceneSeq = 0;
  private posting = false;
  private waiting: { conn: Connection | null; scene: WindowScene | null; at: number }[] = [];
  /** When the oldest scene without a reply was queued; null when every scene has one. */
  private unansweredSince: number | null = null;
  private sceneLate = false;
  /** The last scene queued: its key, when, and her state in it. */
  private sceneQueued: { key: string; at: number; her: Her | null } = { key: '', at: -Infinity, her: null };
  private sceneStatus = '200';
  /** The windows her annotations are on, newest first (`point`). */
  private pointedIds: readonly number[] = [];

  constructor(ports: SurfacePorts) {
    this.ports = ports;
    this.stops.push(ports.link.on((e) => this.linkEvent(e)));
    this.stops.push(ports.workspace.subscribe((data) => this.workspaceChanged(data)));
  }

  stop(): void {
    this.queueScene(null, null, this.seconds());
    this.stopTick?.();
    this.stopTick = null;
    this.conn = null;
    for (const s of this.stops.splice(0)) s();
  }

  /** Each attention sample: its front app stands in until `workspace.watch` answers, and after a helper restart (whose
   *  replayed answer nobody reads) until the next `workspace.changed`. */
  sampled(s: AttentionSample, freshWorkspace = true): void {
    if (!this.frontWatched) this.frontPid = s.front?.pid ?? null;
    if (!freshWorkspace) return;
    const key = JSON.stringify([s.front?.pid, s.front?.windowId, s.frontBounds, s.front?.title]);
    if (this.frontKey !== key) {
      this.frontKey = key;
      this.changed();
    }
  }

  /** The windows her annotations are on, newest first, each time agentd replaces them; [] once there are none. The scene,
   *  built each tick, names them in `pointed` and goes out within SCENE.walkGap and a tick. Each list that names a window
   *  asks for a fresh list: one opened or moved behind the others changed no workspace, and her annotations are
   *  window-local, so a move does not show in them. */
  point(windowIds: readonly number[]): void {
    this.pointedIds = [...windowIds];
    if (windowIds.length > 0) this.changed();
  }

  /** The helper said hello (true) or went (false). */
  helper(running: boolean): void {
    this.running = running;
    this.screens = null;
    if (!running) {
      this.frontWatched = false;
      this.frontKey = null;
      // No reads without the helper: the tracked windows stop and the renderer drops them after 250 ms.
      if (this.conn) {
        this.conn.input = null;
        this.windowPlay(this.conn, null, this.seconds(), false);
      }
      return;
    }
    if (!this.workspaceWatched) void this.watchWorkspace();
    this.changed();
  }

  private async watchWorkspace(): Promise<void> {
    const r = await this.ports.workspace.ensure();
    if (!r.ok) {
      this.ports.log(`SURFACES workspace.watch failed code=${r.error.code}`);
      return;
    }
    this.workspaceWatched = true;
    if (!this.frontWatched && r.result.front_pid !== undefined) {
      this.frontPid = r.result.front_pid;
      this.frontWatched = true;
      this.changed();
    }
  }

  private workspaceChanged(data: Record<string, unknown>): void {
    if (Number.isInteger(data.front_pid) || data.front_pid === null) {
      this.frontPid = data.front_pid as number | null;
      this.frontWatched = true;
    }
    if (data.reason === 'screens') this.screens = null;
    if (this.conn && (data.reason === 'space' || data.reason === 'screens')) {
      this.conn.input = null;
      this.conn.pendingPush = null;
      this.windowPlay(this.conn, null, this.seconds(), false);
    }
    this.changed();
  }

  /** LinkOptions.onSurfaceTrack. */
  track(e: SurfaceTrackEvent): void {
    const c = this.conn;
    if (!c?.tracking) return;
    if (e.kind === 'untrack') {
      c.tracking.untrack(e.trackId);
      c.tracks.delete(e.trackId);
      return;
    }
    if (e.kind === 'attach') {
      c.tracking.attach(e.trackId);
      c.readRequested = true;
      return;
    }
    const replies = c.tracking.track(e.trackId, e.windowId, e.generation, this.seconds());
    if (replies.length === 0) c.tracks.add(e.trackId);
    c.readRequested = true;
    c.readRevision += 1;
    for (const m of replies) this.send(m);
  }

  /** HostLink.surfacesChanged. */
  private changed(): void {
    const c = this.conn;
    if (!c) return;
    c.readRequested = true;
    c.readRevision += 1;
    c.tracking?.refreshSoon();
  }

  private seconds(): number {
    return this.ports.now() / 1000;
  }

  private linkEvent(e: LinkEvent): void {
    if (e.kind === 'hello') {
      this.conn = new Connection(e.hello.pid, e.hello.capabilities.includes('surfaces'));
      this.stopTick ??= this.ports.every(TICK_MS, () => this.tick());
      return;
    }
    if (e.kind === 'lost') {
      this.stopTick?.();
      this.stopTick = null;
      this.conn = null;
      this.queueScene(null, null, this.seconds());
      return;
    }
    const c = this.conn;
    if (e.kind !== 'message' || !c) return;
    const m = e.message;
    if (m.type === 'hit_capsules') {
      c.capsules = capsulesOf(m);
      c.capsulesGlobal = m.space === 'global';
      const box = (a: unknown): Box | null => Array.isArray(a) && a.length === 4 &&
        a.every(n => Number.isFinite(n) && Math.abs(n) <= MAX_COORDINATE) && a[2] > 0 && a[3] > 0
        ? { x: a[0], y: a[1], w: a[2], h: a[3] } : null;
      c.stand = box(m.stand);
      c.visual = c.capsulesGlobal ? box(m.visual) : null;
    } else if (m.type === 'window_frame') {
      if (typeof m.display_id === 'number' && m.display_id !== c.displayId) {
        c.displayId = m.display_id;
        c.restart = true; c.pendingPush = null;
      }
      const f = m.frame as Record<string, number>;
      c.frame = { x: f.x!, y: f.y!, w: f.w!, h: f.h! };
    } else if (m.type === 'character_changed') {
      c.restart = true; c.pendingPush = null; c.dropped = false;
    } else if (m.type === 'drag') {
      if (m.phase === 'begin') { c.dragging = true; c.pendingPush = null; }
      if (m.phase === 'end') { c.dropped = c.dragging; c.dragging = false; }
    }
  }

  /** HostLink.body: the capsules' bounds in global points; null without any. */
  private body(c: Connection): Box | null {
    return this.global(c, capsulesBox(c.capsules));
  }

  /** `box` in the capsules' space, in global points; null without it or, in window points, without her frame. */
  private global(c: Connection, box: Box | null): Box | null {
    if (box === null || c.capsulesGlobal) return box;
    return c.frame && { x: box.x + c.frame.x, y: box.y + c.frame.y, w: box.w, h: box.h };
  }

  private send(m: SurfaceMessage): void {
    if (m.kind === 'surfaces') this.ports.link.sendSurfaces(m.seq, m.windows);
    else this.ports.link.sendSurface(m.update);
  }

  private tick(): void {
    const c = this.conn;
    if (!c) return;
    const link = this.ports.link;
    const now = this.seconds();
    const fresh = c.inputFresh;
    let latest: SurfaceInput | null = null;
    const body = this.body(c);
    const coverPaused = (this.ports.systemPaused()) || c.dragging || link.hidden || c.tracking?.attached != null;
    let interval = Infinity;
    if (this.playing() && body) {
      // Geometry notifications can be unavailable without Accessibility. Follow a moving pointer near her or a title bar.
      const p = this.ports.cursor();
      if (c.pointer && (p.x !== c.pointer.x || p.y !== c.pointer.y)) {
        const near = boxContains(boxGrow(body, 60), p) || c.coverSurfaces.all.some(w => onTitleBand(w.frame, p));
        if (near) c.geometryUntil = now + 0.16;
      }
      c.pointer = p;
      if (now < c.geometryUntil || this.pressedWindow(c, body) !== null) interval = TRACKING.trackInterval;
      else if (c.playPose.rects.length) interval = Math.min(interval, SCENE.maskedRead);
    }
    if (c.tracks.size > 0) interval = c.tracking?.interval ?? TRACKING.trackInterval;
    if (now >= c.recheckAt) {
      c.recheckAt = Infinity;
      c.recheckDue = c.readRequested = true;
    }
    if (!link.hidden && !this.ports.systemPaused()) this.read(c, now, interval);
    if (c.input !== null) {
      const snapshot = c.input;
      c.inputFresh = false;
      // The avatar's own windows never count; its pid is the one from its hello.
      if (c.full?.of !== snapshot) c.full = { of: snapshot, input: { ...snapshot, excludedPids: new Set([...snapshot.excludedPids, c.avatarPid]) } };
      const full = c.full.input;
      // judges each read once; tracking reuses the cached read every tick.
      if (fresh) {
        c.coverSurfaces.update(full, body);
        // The first read after none, or after a null scene, has nothing to differ from.
        if (c.observed) for (const [id, change] of c.coverSurfaces.changed) c.changes.set(id, change);
      }
      if (!coverPaused && body !== null) latest = full;
      for (const m of c.tracking?.tick(now, body, () => (c.inputRevision === c.readRevision ? full : null)) ?? []) {
        if (m.kind === 'surface' && m.update.state === 'gone') c.tracks.delete(m.update.track_id);
        this.send(m);
        if (this.conn !== c) return;
      }
    }
    let change: 'entered' | 'left' | null = null;
    if (coverPaused) change = c.cover.pause();
    else if (body !== null && latest !== null) change = c.cover.update(latest, body, now);
    if (change !== null) {
      link.cursorMoved();
      this.ports.log(`SURFACES cover ${change}`);
    }
    this.passThrough(c, now);
    this.windowPlay(c, body, now, fresh);
    link.setHitExclusions({ above: c.tracking?.attachedAbove ?? c.playPose.rects, passThrough: c.passThrough.rects });
  }

  /** Depth play: the setting on and the renderer listing `window_play`. */
  private playing(): boolean {
    return this.ports.link.capabilities.includes('window_play');
  }

  /** The listed window the press that is down began on, on its frame or title band within reach of her; null without.
   *  Chosen when the press begins: the window then moves away from the press point while it is dragged. */
  private pressedWindow(c: Connection, body: Box): SurfaceWindow | null {
    const p = this.ports.press();
    if (p !== c.press) {
      c.press = p;
      c.pressMoved = false;
      c.pressedId = p !== null && boxContains(boxGrow(body, body.h), p)
        ? c.coverSurfaces.all.find((w) => w.window_id !== DOCK_WINDOW_ID && onFrame(w.frame, p))?.window_id ?? null : null;
    }
    const w = c.pressedId === null ? null : c.coverSurfaces.all.find((x) => x.window_id === c.pressedId) ?? null;
    if (w !== null && c.coverSurfaces.changed.has(w.window_id)) c.pressMoved = true;
    return w;
  }

  /** Posts the scene when agentd should see it, then applies agentd's latest decision. */
  private windowPlay(c: Connection, body: Box | null, now: number, fresh: boolean): void {
    const scene = this.scene(c, body);
    c.observed = scene !== null;
    if (scene === null) {
      c.changes.clear();
      c.dropped = c.recheckDue = false;
      c.recheckAt = Infinity;
      c.decision = restDecision;
    }
    const key = scene !== null && c.built?.scene === scene ? c.built.key : sceneKey(scene), last = this.sceneQueued;
    const due = scene !== null && (c.recheckDue && fresh || now - last.at >= SCENE.heartbeat);
    // While only she moves, at most every SCENE.walkGap.
    const gap = scene !== null && (scene.window_drag || c.changes.size > 0) ? SCENE.gap : SCENE.walkGap;
    const changed = key !== last.key && (now - last.at >= gap || (scene?.her ?? null) !== last.her);
    if (due || changed) {
      c.recheckDue = false;
      this.queueScene(c, scene, now, key);
    }
    this.apply(c, body, now);
  }

  /** What agentd needs to decide; null when nothing is to be decided. */
  private scene(c: Connection, body: Box | null): WindowScene | null {
    const link = this.ports.link, input = c.input, play = this.playing();
    if (c.restart) {
      c.restart = false;
      return null;
    }
    if (!this.running || body === null || input === null || link.hidden || this.ports.systemPaused()
      || !(play || link.capabilities.includes('opacity'))) return null;
    const visual = c.visual ?? body;
    // A raised hand or swaying sleeve changes the silhouette, never the standing anchor.
    const stand = this.global(c, c.stand);
    if (play && stand && !c.dragging && !c.tracking?.attached) body = stand;
    const attached = c.tracking?.attached != null;
    const her: Her = attached ? 'attached' : c.dragging ? 'dragging' : c.dropped ? 'dropped' : 'free';
    const y = this.ports.helperY;
    const pressed = play ? this.pressedWindow(c, body) : null;
    const above = attached ? c.tracking?.attachedAbove ?? null : null;
    // `all` stays the same array over reads that list the same windows and exclude the same pids, and only then.
    const from = [c.displayId, y, play, body.x, body.y, body.w, body.h, visual.x, visual.y, visual.w, visual.h, her, above,
      pressed !== null && c.pressMoved, input.frontPid, c.coverSurfaces.all, this.pointedIds];
    if (c.built !== null && sameParts(c.built.from, from)) return c.built.scene;
    // The Dock is a seat only: no window agentd covers her with, masks or pushes.
    const listed = c.coverSurfaces.all.filter((w) => w.window_id !== DOCK_WINDOW_ID);
    const windows = sceneWindows(listed, body, visual);
    const scene: WindowScene = {
      display_id: c.displayId, y_down: y(1, 0, 0) > y(0, 0, 0), play, body, visual, her,
      attached_visible: attached ? visibleShare(body, above ?? []) : null,
      window_drag: pressed !== null && c.pressMoved,
      front: this.front(c, input, body),
      windows,
      pointed: pointedWindows(listed, this.pointedIds, windows),
    };
    c.built = { from, scene, key: sceneKey(scene) };
    return scene;
  }

  /** The front app's frontmost layer 0 window when the surfaces list it, with the share of her body under it. */
  private front(c: Connection, input: SurfaceInput, body: Box): WindowScene['front'] {
    const pid = input.frontPid;
    if (pid === null || pid === c.avatarPid || input.excludedPids.has(pid)) return null;
    const id = input.windows.find((w) => w.pid === pid && w.layer === 0)?.id;
    const at = id === undefined ? null : c.coverSurfaces.presence(id);
    if (at?.kind !== 'listed') return null;
    const overlap = boxIntersection(at.window.frame, body);
    return { window_id: at.window.window_id, generation: at.window.generation, fraction: overlap ? Math.min(1, overlap.w * overlap.h / (body.w * body.h)) : 0 };
  }

  private queueScene(c: Connection | null, scene: WindowScene | null, now: number, key = sceneKey(scene)): void {
    this.sceneQueued = { key, at: now, her: scene?.her ?? null };
    const last = this.waiting.at(-1);
    if (last && (last.scene !== null || scene === null)) this.waiting.pop();
    this.waiting.push({ conn: c, scene, at: now });
    if (this.ports.windowScene) this.unansweredSince ??= now;
    this.postScene();
  }

  private postScene(): void {
    const post = this.ports.windowScene, next = this.waiting[0];
    if (!post || this.posting || next === undefined) return;
    this.waiting.shift();
    this.posting = true;
    const c = next.conn, scene = next.scene;
    if (c && scene) {
      // The window changes since the last post shorten the gap to the next one only.
      c.changes.clear();
      if (scene.her === 'dropped') c.dropped = false;
    }
    this.sceneSeq += 1;
    void post(this.sceneSeq, scene).then((r) => {
      this.posting = false;
      this.unansweredSince = this.waiting[0]?.at ?? null;
      this.sceneAnswered(c, r);
      this.postScene();
    });
  }

  /** Any reply but a valid 200 is the rest decision: she is shown and not masked. */
  private sceneAnswered(c: Connection | null, r: { status: number; body: unknown }): void {
    const decision = r.status === 200 ? readDecision(r.body) : null;
    const status = r.status === 200 && decision === null ? 'invalid' : String(r.status);
    if (status !== this.sceneStatus) this.ports.log(`SURFACES window_scene ${status}`);
    this.sceneStatus = status;
    if (c === null || this.conn !== c) return;
    const d = c.observed ? decision ?? restDecision : restDecision;
    if (d.why !== c.decision.why) this.ports.log(`SURFACES window_scene why=${d.why}`);
    c.decision = d;
    const now = this.seconds();
    c.recheckAt = d.recheck_s === null ? Infinity : now + d.recheck_s;
    const raw = d.push && c.input?.windows.find((w) => w.id === d.push!.window_id);
    const at = d.push && c.coverSurfaces.presence(d.push.window_id);
    if (d.push && raw && c.input && at?.kind === 'listed' && at.window.generation === d.push.generation) {
      c.pendingPush = { id: raw.id, generation: d.push.generation, pid: raw.pid, bounds: raw.bounds, direction: d.push.direction,
        handY: this.ports.helperY(d.push.hand_y, 0, c.input.mainHeight), due: now + 0.20 };
    }
    this.apply(c, this.body(c), now);
  }

  /** agentd's decision on this read: `window_play`, the drop push and `covered`; rest while agentd is late. */
  private apply(c: Connection, body: Box | null, now: number): void {
    const link = this.ports.link;
    const d = this.late(now) ? restDecision : c.decision;
    let pose = restWindowPose;
    if (this.playing() && body && c.input && !link.hidden && !this.ports.systemPaused() && !c.tracking?.attached) {
      const windows = c.coverSurfaces.all;
      const from = [d, windows, c.dragging, c.visual, body.x, body.y, body.w, body.h];
      if (c.posed !== null && sameParts(c.posed.from, from)) pose = c.posed.pose;
      else {
        pose = c.dragging ? { ...restWindowPose, climb: d.drag_gesture ? dragPhase(body, windows) : 0 }
          : applyDecision(d, windows, c.visual ? boxUnion(body, c.visual) : body);
        c.posed = { from, pose };
      }
      const p = c.pendingPush;
      if (p && (!pose.push || this.ports.pointerDown())) c.pendingPush = null;
      else if (p && now >= p.due) {
        c.pendingPush = null;
        const target = c.coverSurfaces.presence(p.id);
        if (now < p.due + 0.35 && target.kind === 'listed' && target.window.generation === p.generation) {
          const { x, y, w, h } = p.bounds;
          void this.ports.helper.request('windows.nudge', { pid: p.pid, window_id: p.id,
            expected: { x, y, width: w, height: h }, direction: p.direction, contact_y: p.handY }).then(r => {
            this.ports.log('SURFACES window push ' + (r.ok ? (r.result.moved ? 'moved' : 'stationary') : r.error.code));
            this.changed();
          });
        }
      }
    } else c.pendingPush = null;
    if (this.playing() && pose !== c.playPose) {
      // An equal pose is kept as the one sent, so the next tick compares by identity.
      if (JSON.stringify(pose) === JSON.stringify(c.playPose)) c.playPose = pose;
      else if (link.sendWindowPlay(pose)) {
        c.playPose = pose;
        link.cursorMoved();
      }
    }
    if (link.capabilities.includes('opacity')) this.covered(c, d);
  }

  /** A scene has had no reply for SCENE.answer: agentd's last decision no longer holds. */
  private late(now: number): boolean {
    const late = this.unansweredSince !== null && now - this.unansweredSince >= SCENE.answer;
    if (late && !this.sceneLate) this.ports.log(`SURFACES window_scene no reply in ${SCENE.answer} s`);
    this.sceneLate = late;
    return late;
  }

  /** agentd's `covered` while that window is listed; again when another window takes over or it moves. */
  private covered(c: Connection, decision: WindowDecision): void {
    const d = decision.covered;
    const at = d && c.coverSurfaces.presence(d.window_id);
    const w = at?.kind === 'listed' && at.window.generation === d!.generation ? d : null;
    const was = c.coveredWindow;
    if (w === null) {
      if (was !== null) {
        c.coveredWindow = null;
        this.ports.link.sendCovered(null);
      }
      return;
    }
    const sides = (f: Box) => [f.x, f.y, f.x + f.w, f.y + f.h];
    if (was !== null && w.window_id === was.window_id && w.generation === was.generation
      && sides(w.frame).every((v, i) => Math.abs(v - sides(was.frame)[i]!) < COVER.moved)) return;
    c.coveredWindow = { window_id: w.window_id, generation: w.generation, frame: w.frame };
    this.ports.link.sendCovered(c.coveredWindow);
  }

  /** Needs her window's frame; probes the control under the cursor while it is near her. */
  private passThrough(c: Connection, now: number): void {
    const f = c.frame;
    if (f === null) return;
    const g = this.ports.cursor();
    const hp = c.capsulesGlobal ? g : { x: g.x - f.x, y: g.y - f.y };
    const near = nearCapsules(hp, capsulesBox(c.capsules), CURSOR.margin, CURSOR.near);
    c.passThrough.expire(now);
    const mainHeight = this.screens?.mainHeight;
    if (this.running && !this.probing && mainHeight !== undefined && near && !this.ports.link.hidden && !c.dragging
      && c.passThrough.needsProbe(g, now)) {
      this.probing = true;
      const exclude = [...new Set([...(c.input?.excludedPids ?? []), c.avatarPid, ...this.ports.ownPids()])].filter((p) => p > 0);
      // The helper's points are CG's, y down from the primary display's top.
      const y = this.ports.helperY(g.y, 0, mainHeight);
      void this.ports.helper.request('ax.hit_chain', { point: { x: g.x, y }, exclude_pids: exclude }).then((r) => {
        this.probing = false;
        if (this.conn !== c) return;
        c.passThrough.record(g, firstInteractive(r.ok ? readHitChain(r.result, mainHeight, this.ports.helperY) : []), now,
          !r.ok && r.error.code === 'permission_denied');
        this.sendPassThrough(c);
      });
    }
    this.sendPassThrough(c);
  }

  private sendPassThrough(c: Connection): void {
    const rects = c.passThrough.rects;
    if (!this.ports.link.capabilities.includes('pass_through') || rects === c.passSent) return;
    const same = JSON.stringify(rects) === JSON.stringify(c.passSent);
    c.passSent = rects;
    if (!same) this.ports.link.sendPassThrough(rects);
  }

  /** One read at a time, when asked or `interval` after the last. */
  private read(c: Connection, now: number, interval: number): void {
    if (this.reading || !this.running || !(c.readRequested || now - c.readAt >= interval)) return;
    this.reading = true;
    c.readRequested = false;
    c.readAt = now;
    // An in-flight read cannot answer a request that arrived after it was dispatched.
    const revision = c.readRevision;
    void this.readInput().then((input) => {
      this.reading = false;
      if (this.conn !== c || !this.running) return;
      if (input === null) {
        c.input = null;
        this.windowPlay(c, null, this.seconds(), false);
        return;
      }
      c.input = input;
      c.inputRevision = revision;
      c.inputFresh = true;
      this.tick();
    });
  }

  /** The displays when not known or due, then the windows; null when the helper did not answer. */
  private async readInput(): Promise<SurfaceInput | null> {
    const now = this.seconds();
    if (this.screens === null || now - this.screensAt >= TRACKING.snapshotInterval) {
      const r = await this.ports.helper.request('screens.list');
      if (!this.answered('screens.list', r)) return null;
      this.screens = readScreens(r.result, this.ports.helperY);
      this.screensAt = now;
    }
    const screens = this.screens;
    const r = await this.ports.helper.request('windows.list');
    if (!this.answered('windows.list', r)) return null;
    return { windows: readWindows(r.result), excludedPids: new Set(this.ports.ownPids()), screens: screens.screens,
      mainHeight: screens.mainHeight, frontPid: this.frontPid, helperY: this.ports.helperY };
  }

  private answered<K extends HelperOp>(op: K, r: HelperAnswer<K>): r is Extract<HelperAnswer<K>, { ok: true }> {
    if (r.ok) {
      this.failed = null;
      return true;
    }
    if (this.failed !== r.error.code) this.ports.log(`SURFACES ${op} failed code=${r.error.code}`);
    this.failed = r.error.code;
    return false;
  }
}

