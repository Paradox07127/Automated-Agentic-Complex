import {
  applyDecision, type Her, pointedWindows, restDecision, restWindowPose, SCENE, sceneKey, sceneWindows,
  visibleShare, type WindowDecision, type WindowPose, type WindowScene, WindowSpeeds,
} from '../../common/window-scene.ts';
import type { AttentionSample, HelperY } from '../../common/attention.ts';
import {
  type Box, boxContains, boxGrow, boxIntersection, boxUnion, CURSOR, MAX_COORDINATE,
} from '../../common/c3.ts';
import type { HelperAnswer, HelperPort } from '../../common/push-to-talk.ts';
import {
  aboveRects, DesktopSurfaces, DOCK_WINDOW_ID, firstInteractive, keepsDown, nearCapsules, PassThroughCache, readHitChain, readScreens, readWindows, sameList,
  type SurfaceInput, type SurfaceMessage, type SurfaceScreen, type SurfaceWindow, SurfaceTracking, TRACKING,
} from '../../common/surfaces.ts';
import { sameRect } from '../../common/placement.ts';
import { AvatarBody } from '../renderer/body.ts';
import type { HostLink, LinkEvent, SurfaceTrackEvent } from '../renderer/link.ts';
import type { WorkspaceWatch } from '../helper/workspace.ts';
import type { HelperOp } from '../../common/ops.generated.ts';

const TICK_MS = 1000 / 60;
/** Points a side of the covering window moves before it is sent again. */
const COVERED_MOVED = 16;

export type SurfaceLink = Pick<HostLink, 'hidden' | 'on' | 'sendSurfaces' | 'sendSurface' | 'sendCovered' | 'sendPassThrough'
  | 'sendWindowPlay' | 'sendWindowHit'>;

export interface SurfacePorts {
  helper: HelperPort;
  workspace: WorkspaceWatch;
  link: SurfaceLink;
  cursor(): { x: number; y: number };
  ownPids(): readonly number[];
  systemPaused(): boolean;
  pointerDown(): boolean;
  press(): { x: number; y: number } | null;
  windowScene(seq: number, scene: WindowScene | null): Promise<{ status: number; body: unknown }>;
  helperY: HelperY;
  now(): number;
  every(ms: number, fn: () => void): () => void;
  log(line: string): void;
}

class Connection {
  readonly avatarPid: number;
  /** The window she is attached to and follows by herself, and the rects in front of it at the last read. */
  followed: { windowId: number; above: Box[] | null } | null = null;
  readAt = -Infinity;
  readRequested = true;
  readRevision = 0;
  input: SurfaceInput | null = null;
  built: { from: unknown[]; scene: WindowScene; key: string } | null = null;
  posed: { from: unknown[]; pose: WindowPose } | null = null;
  inputRevision = 0;
  inputFresh = false;
  readonly coverSurfaces = new DesktopSurfaces();
  readonly tracking = new SurfaceTracking(this.coverSurfaces);
  readonly speeds = new WindowSpeeds();
  coveredWindow: { window_id: number; generation: number; frame: Box } | null = null;
  /** A new object per press. */
  press: { x: number; y: number } | null = null;
  /** The window it holds by its frame, and that frame then. */
  pressed: { id: number; frame: Box } | null = null;
  pressMoved = false;
  readonly passThrough = new PassThroughCache();
  passSent: Box[] = [];
  readonly body = new AvatarBody();
  dragging = false;
  displayId: number | null = null;
  visual: Box | null = null;
  stand: Box | null = null;
  playPose: WindowPose = restWindowPose;
  dropped = false;
  pointer: { x: number; y: number } | null = null;
  geometryUntil = 0;
  pendingPush: { id: number; generation: number; pid: number; bounds: Box; direction: number; handY: number; due: number } | null = null;
  decision: WindowDecision = restDecision;
  /** A window came, rose or moved since the last scene. */
  windowsMoved = false;
  observed = false;
  /** Goes up at each null scene: an answer to a scene from before it no longer counts. */
  life = 0;
  /** The next scene is null, so agentd starts over. */
  restart = false;
  recheckAt = Infinity;
  recheckDue = false;
  constructor(avatarPid: number) {
    this.avatarPid = avatarPid;
  }

  get attached(): boolean {
    return this.followed !== null || this.tracking.attached != null;
  }

  get attachedAbove(): Box[] | null {
    return this.followed ? this.followed.above : this.tracking.attachedAbove ?? null;
  }
}

const onTitleBand = (r: Box, p: { x: number; y: number }) =>
  p.x >= r.x && p.x <= r.x + r.w && Math.min(Math.abs(p.y - r.y), Math.abs(p.y - r.y - r.h)) < 32;

const onFrame = (r: Box, p: { x: number; y: number }) =>
  onTitleBand(r, p)
  || (p.y >= r.y && p.y <= r.y + r.h && Math.min(Math.abs(p.x - r.x), Math.abs(p.x - r.x - r.w)) < 8);

export class SurfaceSource {
  private readonly ports: SurfacePorts;
  private conn: Connection | null = null;
  private running = false;
  private reading = false;
  private probing = false;
  /** Read again every `snapshotInterval`: a hidden Dock or a moved taskbar changes no display. */
  private screens: { screens: SurfaceScreen[]; mainHeight: number } | null = null;
  private screensAt = -Infinity;
  /** Goes up when the displays, the Space or the helper change: an answer asked for before it is of the old ones. */
  private layout = 0;
  private frontPid: number | null = null;
  /** The watch gave the front app: the attention sample's no longer sets it. */
  private frontWatched = false;
  private workspaceWatched = false;
  private readonly failed = new Map<HelperOp, string>();
  private readonly stops: (() => void)[] = [];
  private stopTick: (() => void) | null = null;
  private frontKey: string | null = null;
  private sceneSeq = 0;
  private posting = false;
  private waiting: { conn: Connection | null; life: number; scene: WindowScene | null; at: number }[] = [];
  private unansweredSince: number | null = null;
  private sceneLate = false;
  private sceneQueued: { key: string; at: number; her: Her | null } = { key: '', at: -Infinity, her: null };
  private sceneStatus = '200';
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

  sampled(s: AttentionSample, freshWorkspace: boolean): void {
    if (!this.frontWatched) this.frontPid = s.front?.pid ?? null;
    if (!freshWorkspace) return;
    const key = JSON.stringify([s.front?.pid, s.front?.windowId, s.frontBounds, s.front?.title]);
    if (this.frontKey !== key) {
      this.frontKey = key;
      this.changed();
    }
  }

  /** Her annotations are window-local, so a move of a window behind the others shows in no workspace change: ask for a read. */
  point(windowIds: readonly number[]): void {
    this.pointedIds = [...windowIds];
    if (windowIds.length > 0) this.changed();
  }

  helper(running: boolean): void {
    this.running = running;
    this.screens = null;
    this.layout += 1;
    if (!running) {
      this.frontWatched = false;
      this.frontKey = null;
      // No reads without the helper: the Mac's renderer drops the tracked windows after 250 ms.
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
    if (data.reason === 'space' || data.reason === 'screens') {
      this.layout += 1;
      if (this.conn) {
        this.conn.input = null;
        this.conn.pendingPush = null;
        this.windowPlay(this.conn, null, this.seconds(), false);
      }
    }
    this.changed();
  }

  track(e: SurfaceTrackEvent): void {
    const c = this.conn;
    if (!c) return;
    if (e.kind === 'untrack') {
      c.tracking.untrack(e.trackId);
      return;
    }
    if (e.kind === 'attach') {
      c.followed = e.windowId === null ? null : { windowId: e.windowId, above: null };
      c.tracking.attach(e.trackId);
      c.readRequested = true;
      return;
    }
    const replies = c.tracking.track(e.trackId, e.windowId, e.generation, this.seconds());
    c.readRequested = true;
    c.readRevision += 1;
    for (const m of replies) this.send(m);
  }

  private changed(): void {
    const c = this.conn;
    if (!c) return;
    c.readRequested = true;
    c.readRevision += 1;
    c.tracking.refreshSoon();
  }

  private seconds(): number {
    return this.ports.now() / 1000;
  }

  private linkEvent(e: LinkEvent): void {
    if (e.kind === 'hello') {
      this.conn = new Connection(e.hello.pid);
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
    c.body.message(m);
    if (m.type === 'hit_capsules') {
      const box = (a: unknown): Box | null => Array.isArray(a) && a.length === 4 &&
        a.every(n => Number.isFinite(n) && Math.abs(n) <= MAX_COORDINATE) && a[2] > 0 && a[3] > 0
        ? { x: a[0], y: a[1], w: a[2], h: a[3] } : null;
      c.stand = box(m.stand);
      c.visual = box(m.visual);
    } else if (m.type === 'window_frame') {
      if (typeof m.display_id === 'number' && m.display_id !== c.displayId) {
        c.displayId = m.display_id;
        c.restart = true; c.pendingPush = null;
      }
    } else if (m.type === 'character_changed') {
      c.restart = true; c.pendingPush = null; c.dropped = false;
    } else if (m.type === 'drag') {
      if (m.phase === 'begin') { c.dragging = true; c.pendingPush = null; }
      if (m.phase === 'end') { c.dropped = c.dragging; c.dragging = false; }
    }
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
    const body = c.body.box;
    let interval = Infinity, pressed = false;
    if (body) {
      // Geometry notifications need Accessibility: follow a pointer moving near her or a title bar.
      const p = this.ports.cursor();
      if (c.pointer && (p.x !== c.pointer.x || p.y !== c.pointer.y)) {
        const near = boxContains(boxGrow(body, 60), p) || c.coverSurfaces.all.some(w => onTitleBand(w.frame, p));
        if (near) c.geometryUntil = now + 0.16;
      }
      c.pointer = p;
      pressed = this.pressedWindow(c, body) !== null;
      if (now < c.geometryUntil || pressed) interval = TRACKING.trackInterval;
      else if (c.playPose.rects.length) interval = Math.min(interval, SCENE.maskedRead);
    }
    if (c.followed) interval = Math.min(interval, SCENE.maskedRead);
    if (c.tracking.any) interval = c.tracking.interval(now, pressed);
    if (now >= c.recheckAt) {
      c.recheckAt = Infinity;
      c.recheckDue = c.readRequested = true;
    }
    if (!link.hidden && !this.ports.systemPaused()) this.read(c, now, interval);
    if (c.input !== null) {
      const full = c.input;
      c.inputFresh = false;
      if (fresh) {
        c.coverSurfaces.update(full, body);
        c.speeds.read(c.coverSurfaces.all, now);
        if (c.followed) c.followed.above = aboveRects(full, c.followed.windowId, body);
        // The first read after none, or after a null scene, has nothing to differ from.
        if (c.observed && c.coverSurfaces.changed) c.windowsMoved = true;
      }
      for (const m of c.tracking.tick(now, body, () => (c.inputRevision === c.readRevision ? full : null))) {
        this.send(m);
        if (this.conn !== c) return;
      }
    }
    this.passThrough(c, now);
    this.windowPlay(c, body, now, fresh);
  }

  /** The windows in front of her, in C3 global points. */
  get covers(): readonly Box[] { return this.conn ? this.conn.attachedAbove ?? this.conn.playPose.rects : []; }

  private pressedWindow(c: Connection, body: Box): SurfaceWindow | null {
    const p = this.ports.press();
    if (p !== c.press) {
      c.press = p;
      c.pressMoved = false;
      const at = p !== null && boxContains(boxGrow(body, body.h), p)
        ? c.coverSurfaces.all.find((w) => w.window_id !== DOCK_WINDOW_ID && onFrame(w.frame, p)) : undefined;
      c.pressed = at ? { id: at.window_id, frame: at.frame } : null;
    }
    const held = c.pressed;
    if (held === null) return null;
    const w = c.coverSurfaces.all.find((x) => x.window_id === held.id) ?? null;
    if (w !== null && !sameRect(w.frame, held.frame)) c.pressMoved = true;
    return w;
  }

  private windowPlay(c: Connection, body: Box | null, now: number, fresh: boolean): void {
    const scene = this.scene(c, body, now);
    c.observed = scene !== null;
    if (scene === null) {
      c.life += 1;
      c.windowsMoved = c.dropped = c.recheckDue = false;
      c.recheckAt = Infinity;
      c.decision = restDecision;
    }
    const key = scene !== null && c.built?.scene === scene ? c.built.key : sceneKey(scene), last = this.sceneQueued;
    const due = scene !== null && (c.recheckDue && fresh || now - last.at >= SCENE.heartbeat);
    // While only she moves, at most every SCENE.walkGap.
    const gap = scene !== null && (scene.window_drag || c.windowsMoved) ? SCENE.gap : SCENE.walkGap;
    const changed = key !== last.key && (now - last.at >= gap || (scene?.her ?? null) !== last.her);
    if (due || changed) {
      c.recheckDue = c.windowsMoved = false;
      this.queueScene(c, scene, now, key);
    }
    this.apply(c, body, now);
  }

  private scene(c: Connection, body: Box | null, now: number): WindowScene | null {
    const link = this.ports.link, input = c.input;
    if (c.restart) {
      c.restart = false;
      return null;
    }
    if (!this.running || body === null || input === null || link.hidden || this.ports.systemPaused()) return null;
    const visual = c.body.placed(c.visual) ?? body;
    // A raised hand or swaying sleeve changes the silhouette, never the standing anchor.
    const stand = c.body.placed(c.stand);
    if (stand && !c.dragging && !c.attached) body = stand;
    const attached = c.attached;
    const her: Her = attached ? 'attached' : c.dragging ? 'dragging' : c.dropped ? 'dropped' : 'free';
    const y = this.ports.helperY;
    const pressed = this.pressedWindow(c, body);
    const above = attached ? c.attachedAbove : null;
    const speeds = c.speeds.at(now);
    // `all` stays the same array only over equal reads.
    const from = [c.displayId, y, input.mainHeight, input.screens, body.x, body.y, body.w, body.h, visual.x, visual.y, visual.w, visual.h, her, above,
      pressed !== null && c.pressMoved, input.frontPid, c.coverSurfaces.all, speeds, this.pointedIds];
    if (c.built !== null && sameList(c.built.from, from)) return c.built.scene;
    // The Dock is a seat only: no window agentd covers her with, masks or pushes.
    const listed = c.coverSurfaces.all.filter((w) => w.window_id !== DOCK_WINDOW_ID);
    const windows = sceneWindows(listed, body, visual, speeds);
    const scene: WindowScene = {
      display_id: c.displayId, y_down: keepsDown(y), main_height: input.mainHeight,
      screens: input.screens.map((s) => ({ display_id: s.displayId, frame: s.frame })), body, visual, her,
      attached_visible: attached ? visibleShare(body, above ?? []) : null,
      window_drag: pressed !== null && c.pressMoved,
      front: this.front(c, input, body),
      windows,
      pointed: pointedWindows(listed, this.pointedIds, windows, speeds),
    };
    c.built = { from, scene, key: sceneKey(scene) };
    return scene;
  }

  private front(c: Connection, input: SurfaceInput, body: Box): WindowScene['front'] {
    const pid = input.frontPid;
    if (pid === null || input.excludedPids.has(pid)) return null;
    const ids = new Set(input.windows.filter((w) => w.pid === pid).map((w) => w.id));
    const at = c.coverSurfaces.all.find((w) => ids.has(w.window_id));
    if (at === undefined) return null;
    const overlap = boxIntersection(at.frame, body);
    return { window_id: at.window_id, generation: at.generation, frame: at.frame, fraction: overlap ? Math.min(1, overlap.w * overlap.h / (body.w * body.h)) : 0 };
  }

  private queueScene(c: Connection | null, scene: WindowScene | null, now: number, key = sceneKey(scene)): void {
    this.sceneQueued = { key, at: now, her: scene?.her ?? null };
    if (scene === null) this.waiting = [];
    else if (this.waiting.at(-1)?.scene) this.waiting.pop();
    this.waiting.push({ conn: c, life: c?.life ?? 0, scene, at: now });
    this.unansweredSince ??= now;
    this.postScene();
  }

  private postScene(): void {
    if (this.posting) return;
    const next = this.waiting.shift();
    if (!next) return;
    this.posting = true;
    const { conn: c, life, scene } = next;
    if (c && scene?.her === 'dropped') c.dropped = false;
    this.sceneSeq += 1;
    void this.ports.windowScene(this.sceneSeq, scene).then((r) => {
      this.posting = false;
      this.unansweredSince = this.waiting[0]?.at ?? null;
      this.sceneAnswered(c, life, r);
      this.postScene();
    });
  }

  private sceneAnswered(c: Connection | null, life: number, r: { status: number; body: unknown }): void {
    const decision = r.status === 200 ? r.body as WindowDecision : null;
    const status = String(r.status);
    if (status !== this.sceneStatus) this.ports.log(`SURFACES window_scene ${status}`);
    this.sceneStatus = status;
    if (c === null || this.conn !== c) return;
    const d = c.observed && c.life === life ? decision ?? restDecision : restDecision;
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
    if (d.hit && c.coverSurfaces.presence(d.hit.window_id).kind === 'listed') this.ports.link.sendWindowHit(d.hit);
    this.apply(c, c.body.box, now);
  }

  private apply(c: Connection, body: Box | null, now: number): void {
    const link = this.ports.link;
    const d = this.late(now) ? restDecision : c.decision;
    let pose = restWindowPose;
    if (body && c.input && !link.hidden && !this.ports.systemPaused() && !c.attached) {
      const windows = c.coverSurfaces.all;
      const visual = c.body.placed(c.visual);
      const from = [d, windows, c.dragging, visual?.x, visual?.y, visual?.w, visual?.h, body.x, body.y, body.w, body.h];
      if (c.posed !== null && sameList(c.posed.from, from)) pose = c.posed.pose;
      else {
        pose = c.dragging ? restWindowPose : applyDecision(d, windows, visual ? boxUnion(body, visual) : body);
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
    if (pose !== c.playPose) {
      // An equal pose is kept as the one sent, so the next tick compares by identity.
      if (JSON.stringify(pose) === JSON.stringify(c.playPose)) c.playPose = pose;
      else if (link.sendWindowPlay(pose)) c.playPose = pose;
    }
    this.covered(c, d);
  }

  private late(now: number): boolean {
    const late = this.unansweredSince !== null && now - this.unansweredSince >= SCENE.answer;
    if (late && !this.sceneLate) this.ports.log(`SURFACES window_scene no reply in ${SCENE.answer} s`);
    this.sceneLate = late;
    return late;
  }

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
      && sides(w.frame).every((v, i) => Math.abs(v - sides(was.frame)[i]!) < COVERED_MOVED)) return;
    c.coveredWindow = { window_id: w.window_id, generation: w.generation, frame: w.frame };
    this.ports.link.sendCovered(c.coveredWindow);
  }

  private passThrough(c: Connection, now: number): void {
    if (c.body.frame === null) return;
    const g = this.ports.cursor();
    const near = nearCapsules(g, c.body.box, CURSOR.margin, CURSOR.near);
    c.passThrough.expire(now);
    const mainHeight = this.screens?.mainHeight;
    if (this.running && !this.probing && mainHeight !== undefined && near && !this.ports.link.hidden
      && !this.ports.systemPaused() && !c.dragging && c.passThrough.needsProbe(g, now)) {
      this.probing = true;
      const y = this.ports.helperY(g.y, 0, mainHeight), layout = this.layout;
      void this.ports.helper.request('ax.hit_chain', { point: { x: g.x, y }, exclude_pids: [...this.excluded(c)] }).then((r) => {
        this.probing = false;
        if (this.conn !== c || this.layout !== layout) return;
        c.passThrough.record(g, firstInteractive(r.ok ? readHitChain(r.result, mainHeight, this.ports.helperY) : []), now,
          !r.ok && r.error.code === 'permission_denied');
        this.sendPassThrough(c);
      });
    }
    this.sendPassThrough(c);
  }

  private sendPassThrough(c: Connection): void {
    const rects = c.passThrough.rects;
    if (rects === c.passSent) return;
    const same = JSON.stringify(rects) === JSON.stringify(c.passSent);
    c.passSent = rects;
    if (!same) this.ports.link.sendPassThrough(rects);
  }

  private read(c: Connection, now: number, interval: number): void {
    if (this.reading || !this.running || !(c.readRequested || now - c.readAt >= interval)) return;
    this.reading = true;
    c.readRequested = false;
    c.readAt = now;
    // An in-flight read cannot answer a request that arrived after it was sent.
    const revision = c.readRevision, layout = this.layout;
    void this.readInput(c, layout).then((input) => {
      this.reading = false;
      if (this.conn !== c || !this.running || this.layout !== layout) return;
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

  /** The app's processes with the connected renderer's: no window of theirs counts. */
  private excluded(c: Connection): Set<number> {
    return new Set([...this.ports.ownPids(), c.avatarPid]);
  }

  private async readInput(c: Connection, layout: number): Promise<SurfaceInput | null> {
    const now = this.seconds();
    if (this.screens === null || now - this.screensAt >= TRACKING.snapshotInterval) {
      const r = await this.ports.helper.request('screens.list');
      if (!this.answered('screens.list', r) || this.layout !== layout) return null;
      this.screens = readScreens(r.result, this.ports.helperY);
      this.screensAt = now;
    }
    const screens = this.screens;
    const r = await this.ports.helper.request('windows.list');
    if (!this.answered('windows.list', r)) return null;
    return { windows: readWindows(r.result), excludedPids: this.excluded(c), screens: screens.screens,
      mainHeight: screens.mainHeight, frontPid: this.frontPid, helperY: this.ports.helperY };
  }

  private answered<K extends HelperOp>(op: K, r: HelperAnswer<K>): r is Extract<HelperAnswer<K>, { ok: true }> {
    if (r.ok) {
      this.failed.delete(op);
      return true;
    }
    if (this.failed.get(op) !== r.error.code) this.ports.log(`SURFACES ${op} failed code=${r.error.code}`);
    this.failed.set(op, r.error.code);
    return false;
  }
}
