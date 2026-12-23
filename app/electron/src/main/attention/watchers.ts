import { type ActivityPolicy, DEFAULT_POLICY } from '../../common/activity.ts';
import type { AttentionSample, ReflexState } from '../../common/attention.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { ControlTargets, gap, KEEP_CLEAR, type KeepClearRect, NearClickCells, NearClickCount } from '../../common/keepclear.ts';
import type { Rect } from '../../common/placement.ts';
import type { Subsystem } from '../../common/plugins.ts';
import type { HelperPort } from '../../common/push-to-talk.ts';
import { every } from '../../common/sleep.ts';
import { DEFAULT_TIMELINE_POLICY, type TimelinePolicy } from '../../common/timeline.ts';
import { ActivityRecorder } from '../activity/recorder.ts';
import type { AxWatchMux } from './ax-watch.ts';
import { GiveWay } from '../give-way/loop.ts';
import type { WorkspaceWatch } from '../helper/workspace.ts';
import { helperYFor, rendererExcludesCapture } from '../platform/index.ts';
import { AvatarBody } from '../renderer/body.ts';
import type { HostLink, SurfaceTrackEvent } from '../renderer/link.ts';
import { type SurfaceLink, type SurfacePorts, SurfaceSource } from '../surfaces/source.ts';
import { TimelineRecorder } from '../timeline/recorder.ts';
import type { BlacklistFile } from './blacklist.ts';
import { MouseDowns } from './mouse-downs.ts';

/** The link's tick, which runs the `control` hover. */
const TICK_MS = 1000 / 60;

interface WatcherOptions {
  helper: HelperPort;
  workspace: WorkspaceWatch;
  link: SurfaceLink & Pick<HostLink, 'hello' | 'lastCursorHit' | 'passThrough'>;
  saved(): Record<string, unknown> | null;
  /** The pointer in C3 global points. */
  cursor(): { x: number; y: number };
  /** The primary display's height in points. */
  mainHeight(): number;
  /** Placement units per point at `p` in C3 global points. */
  unitAt(p: { x: number; y: number }): number;
  ownPids(): readonly number[];
  /** The attention sampler; null without one. */
  attention(): { readonly reflex: ReflexState | null; readonly systemPaused: boolean } | null;
  windowScene?: SurfacePorts['windowScene'];
  avatarHidden(): boolean;
  /** setAvatarHidden with the capture rule's reason. */
  setHidden(hidden: boolean, reason: 'capture' | 'capture_end'): void;
  log(line: string): void;
  linkLog(line: string): void;
}

interface ShellWatchers {
  helper(running: boolean): void;
  event(name: string, data: Record<string, unknown>): void;
  sampled(s: AttentionSample, freshWorkspace?: boolean): void;
  track(e: SurfaceTrackEvent): void;
  /** SurfaceSource.point: the windows her annotations are on. */
  point(windowIds: readonly number[]): void;
  /** The user's screen targets as last read, taken into the placement space by `fromC3`. */
  keepClear(fromC3: (r: Rect) => Rect): KeepClearRect[];
  /** The capture rule hides her. */
  readonly captureHidden: boolean;
  /** She was hidden or shown for a reason other than a capture. */
  userSetHidden(): void;
  /** `listener` hears each mouse press of the user's, at the pointer in C3 global points, until the returned function is called. */
  onMouseDown(listener: (at: { x: number; y: number }) => void): () => void;
  /** HostLink.cursorState.nearClicks10s, for the attention sampler's `near_clicks_10s`. */
  nearClicks10s(): number;
  /** HostLink.buttonsDown: a button is down, or with a helper that sends no `mouse_up` a press came since the last tick. */
  readonly buttonsDown: boolean;
  stop(): void;
}

export function shellWatchers(o: WatcherOptions): ShellWatchers {
  const y = helperYFor();
  const seconds = () => performance.now() / 1000;
  const link = o.link;
  // The renderer link connection's: new at each hello.
  let controls = new ControlTargets();
  let cells = new NearClickCells();
  let controlHoverActive = false;
  const kinematics = new NearClickCount();
  const surfaceTicks = new Set<() => void>();
  let wantsWatcherTick = false;
  let clockCancel: (() => void) | null = null;
  let pausedFlushed = false;
  let ticking = false;
  let readCachedCursor: (() => { x: number; y: number }) | null = null;
  const readCursor = (): { x: number; y: number } => (readCachedCursor ? readCachedCursor() : o.cursor());
  const isPaused = (): boolean => link.hidden || o.avatarHidden() || (o.attention()?.systemPaused ?? false);
  const stopClock = (): void => {
    clockCancel?.();
    clockCancel = null;
  };
  const sharedEvery = (ms: number, fn: () => void): (() => void) => {
    if (ms !== TICK_MS) return every(ms, fn);
    surfaceTicks.add(fn);
    syncClock();
    return () => {
      surfaceTicks.delete(fn);
      syncClock();
    };
  };
  const surfaces = new SurfaceSource({
    helper: o.helper, workspace: o.workspace, link, cursor: readCursor, ownPids: o.ownPids,
    systemPaused: () => o.attention()?.systemPaused ?? false, helperY: y,
    pointerDown: () => mouse.buttonsDown, press: () => (mouse.buttonsDown ? pressAt : null),
    ...(o.windowScene && { windowScene: o.windowScene }), now: () => performance.now(), every: sharedEvery, log: o.linkLog,
  });
  let rects: KeepClearRect[] = [];
  const giveWay = new GiveWay({
    helper: o.helper, workspace: o.workspace, ownPids: o.ownPids, reflex: () => o.attention()?.reflex ?? null,
    keepClear: (next) => { rects = next; },
    // A fullscreen app is given way to, not hidden from.
    hideOnScreenCapture: () => !rendererExcludesCapture() && o.saved()?.hide_on_screen_capture !== false,
    avatarHidden: o.avatarHidden, systemPaused: () => o.attention()?.systemPaused ?? false,
    setHidden: (hidden, reason) => {
      o.setHidden(hidden, reason);
      syncClock();
    },
    log: (line) => o.linkLog(`HOSTLINK ${line}`), helperY: y, mainHeight: o.mainHeight, unitAt: o.unitAt,
  });
  let avatar: AvatarBody | null = null;
  const unlisten = link.on((e) => {
    if (e.kind === 'hello') {
      avatar = new AvatarBody();
      controls = new ControlTargets();
      cells = new NearClickCells();
      controlHoverActive = false;
      pausedFlushed = false;
      wantsWatcherTick = true;
      syncClock();
      syncMouseDemand();
    } else if (e.kind === 'lost') {
      wantsWatcherTick = false;
      avatar = null;
      controlHoverActive = false;
      pausedFlushed = false;
      syncClock();
      syncMouseDemand();
    } else if (e.kind === 'message' && avatar && (e.message.type === 'hit_capsules' || e.message.type === 'window_frame')) {
      avatar.message(e.message);
      syncClock();
    }
  });
  const unwatchWorkspace = o.workspace.subscribe(() => syncClock());
  /** A press since the last tick, and `buttonsDown()` with mouse.buttonsDown. */
  let pressed = false;
  /** Where the latest press began. */
  let pressAt: { x: number; y: number } | null = null;
  const mouse = new MouseDowns({ helper: o.helper, cursor: readCursor, now: seconds, log: o.log });
  let outsideListeners = 0;
  function syncMouseDemand(): void {
    mouse.setWanted(link.hello !== null || outsideListeners > 0);
  }
  syncMouseDemand();
  // A press is also a near click.
  mouse.on((at, ts) => {
    pressed = true;
    pressAt = at;
    const box = avatar?.box ?? null, unit = o.unitAt(at);
    kinematics.click(ts, at, box, avatar?.hit(at) ?? false, unit);
    if (avatar?.frame && link.capabilities.includes('keep_clear') && !link.lastCursorHit && box !== null
      && gap({ ...at, w: 0, h: 0 }, box) <= KEEP_CLEAR.near * unit) cells.record(at, ts, unit);
    syncClock();
  });
  function tick(): void {
    const a = avatar, press = pressed;
    pressed = false;
    if (!a || (o.attention()?.systemPaused ?? false)) return;
    if (!link.hidden && a.frame && link.capabilities.includes('keep_clear')
      && (link.passThrough.length > 0 || controls.rects.length > 0 || controlHoverActive)) {
      controls.update(readCursor(), link.passThrough, press, seconds());
      controlHoverActive = link.passThrough.length > 0;
    }
  }
  function runSharedTick(): void {
    if (ticking) return;
    const paused = isPaused();
    if (paused && pausedFlushed && !pressed) {
      stopClock();
      return;
    }
    ticking = true;
    let cached: { x: number; y: number } | null = null;
    readCachedCursor = () => (cached ??= o.cursor());
    try {
      for (const fn of [...surfaceTicks]) fn();
      if (wantsWatcherTick) tick();
    } finally {
      readCachedCursor = null;
      ticking = false;
    }
    if (paused) {
      pausedFlushed = true;
      if (!pressed) stopClock();
    } else {
      pausedFlushed = false;
    }
  }
  function syncClock(): void {
    const active = surfaceTicks.size > 0 || wantsWatcherTick;
    if (!active) {
      stopClock();
      return;
    }
    const paused = isPaused();
    if (!paused) {
      pausedFlushed = false;
      clockCancel ??= every(TICK_MS, runSharedTick);
      return;
    }
    if (!pausedFlushed) runSharedTick();
    if (pressed) clockCancel ??= every(TICK_MS, runSharedTick);
    else stopClock();
  }
  return {
    helper(running) {
      surfaces.helper(running);
      giveWay.helper(running);
      mouse.helper(running);
      syncClock();
    },
    event(name, data) {
      mouse.event(name, data);
    },
    sampled(s, freshWorkspace = true) {
      giveWay.sampled(s, freshWorkspace);
      surfaces.sampled(s, freshWorkspace);
      syncClock();
    },
    track: (e) => {
      surfaces.track(e);
      syncClock();
    },
    point: (ids) => {
      surfaces.point(ids);
      syncClock();
    },
    // The screen targets, then the controls, then the near click cells.
    keepClear: (fromC3) => [...rects, ...controls.rects.map((frame) => ({ kind: 'control' as const, frame })),
      ...cells.rects(seconds()).map((frame) => ({ kind: 'near_clicks' as const, frame }))].map((k) => ({ kind: k.kind, frame: fromC3(k.frame) })),
    get captureHidden() { return giveWay.captureHidden; },
    userSetHidden: () => {
      giveWay.userSetHidden();
      syncClock();
    },
    onMouseDown(listener) {
      outsideListeners += 1;
      syncMouseDemand();
      const cancel = mouse.on((at) => listener(at));
      return () => {
        cancel();
        outsideListeners -= 1;
        syncMouseDemand();
      };
    },
    nearClicks10s: () => kinematics.count(seconds()),
    get buttonsDown() { return pressed || mouse.buttonsDown; },
    stop() {
      wantsWatcherTick = false;
      surfaceTicks.clear();
      stopClock();
      mouse.setWanted(false);
      unwatchWorkspace();
      unlisten();
      giveWay.stop();
      surfaces.stop();
    },
  };
}

interface RecorderOptions {
  helper: WatcherOptions['helper'];
  axWatch: AxWatchMux;
  workspace: WorkspaceWatch;
  blacklist: BlacklistFile;
  agentd: Pick<AgentdApi, 'request'>;
  saved(): Record<string, unknown> | null;
  ownPids(): readonly number[];
  /** shellPlan of the plug-ins agentd runs with, read each time agentd starts. */
  plan(): ReadonlySet<Subsystem>;
  /** The attention sampler: both recorders run only while its `reading` says agentd confirmed its intake is on; null without one. */
  attention(): { readonly reading: boolean } | null;
  log(line: string): void;
  /** Tests drive the timers. */
  clock?: { every(ms: number, fn: () => void): () => void };
}

interface ShellRecorders {
  helper(running: boolean): void;
  event(name: string, data: Record<string, unknown>): void;
  sampled(s: AttentionSample): void;
  agentd(running: boolean): void;
  stop(): void;
}

export function shellRecorders(o: RecorderOptions): ShellRecorders {
  const clock = o.clock ?? { every };
  // Until agentd answers, its intake may be paused: the recorders wait.
  const intakePaused = () => !(o.attention()?.reading ?? false);
  // The status, 0 when agentd could not be reached.
  const postStatus = (path: string) => async (body: unknown) => {
    try {
      return (await o.agentd.request('POST', path, body)).status;
    } catch {
      return 0;
    }
  };
  const timeline = new TimelineRecorder({
    helper: o.helper,
    post: postStatus('/context/timeline'),
    blacklist: () => o.blacklist.rules(),
    policy: (): TimelinePolicy => {
      const s = o.saved();
      if (s === null) return DEFAULT_TIMELINE_POLICY;
      return { allowActions: s.share_actions === true, allowWindowText: s.share_window_text === true,
        allowTypedText: s.share_typed_text === true, redact: s.redact_sensitive !== false };
    },
    intakePaused, pauses: () => o.axWatch.pauses, ownPids: o.ownPids, now: Date.now, every: clock.every, log: o.log,
  });
  const activity = new ActivityRecorder({
    helper: o.helper,
    axWatch: o.axWatch,
    workspace: o.workspace,
    post: postStatus('/context/events'),
    blacklist: () => o.blacklist.rules(),
      policy: (): ActivityPolicy => {
      const s = o.saved();
      if (s === null) return DEFAULT_POLICY;
      return { allowTypedText: s.share_typed_text === true, senseCounts: s.sense_input_counts !== false, redact: s.redact_sensitive !== false };
    },
    intakePaused, ownPids: o.ownPids, now: Date.now, every: clock.every, log: o.log, timeline: (e) => timeline.mirror(e),
  });
  return {
    helper: (running) => activity.helper(running),
    event(name, data) {
      timeline.event(name, data);
    },
    sampled(s) {
      activity.update(s);
      timeline.update(s);
    },
    agentd(running) {
      const plan = o.plan();
      if (running && plan.has('activity')) activity.start();
      else activity.stop();
      if (running && plan.has('timeline')) timeline.start();
      else timeline.stop();
    },
    stop() {
      activity.stop();
      timeline.stop();
    },
  };
}
