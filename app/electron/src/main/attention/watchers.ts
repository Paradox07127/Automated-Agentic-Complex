import type { AttentionSample, ReflexState } from '../../common/attention.ts';
import type { Box } from '../../common/c3.ts';
import type { AgentdApi } from '../../common/c6.ts';
import type { KeepClearRect } from '../../common/keepclear.ts';
import type { Rect } from '../../common/placement.ts';
import type { Subsystem } from '../../common/plugins.ts';
import type { HelperPort } from '../../common/push-to-talk.ts';
import { captureMode } from '../../common/settings.ts';
import { every } from '../../common/sleep.ts';
import { DEFAULT_TIMELINE_POLICY, type TimelinePolicy } from '../../common/timeline.ts';
import type { AxWatchMux } from './ax-watch.ts';
import { GiveWay } from '../give-way/loop.ts';
import type { WorkspaceWatch } from '../helper/workspace.ts';
import { shellPlatform, traits } from '../platform/index.ts';
import type { HostLink, SurfaceTrackEvent } from '../renderer/link.ts';
import { type SurfaceLink, type SurfacePorts, SurfaceSource } from '../surfaces/source.ts';
import { TimelineRecorder } from '../timeline/recorder.ts';
import type { BlacklistFile } from './blacklist.ts';
import { MouseDowns } from './mouse-downs.ts';
import { slip } from '../log.ts';

interface WatcherOptions {
  helper: HelperPort;
  workspace: WorkspaceWatch;
  link: SurfaceLink & Pick<HostLink, 'hello'>;
  saved(): Record<string, unknown> | null;
  /** The pointer in C3 global points. */
  cursor(): { x: number; y: number };
  inputTime(): number;
  /** The primary display's height in points. */
  mainHeight(): number;
  /** Placement units per point at `p` in C3 global points. */
  unitAt(p: { x: number; y: number }): number;
  ownPids(): readonly number[];
  /** The attention sampler; null without one. */
  attention(): { readonly reflex: ReflexState | null; readonly systemPaused: boolean } | null;
  windowScene: SurfacePorts['windowScene'];
  avatarHidden(): boolean;
  collaborating(): boolean;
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
  /** The windows in front of her, in C3 global points. */
  readonly covers: readonly Box[];
  /** The user's screen targets as last read, taken into the placement space by `fromC3`. */
  keepClear(fromC3: (r: Rect) => Rect): KeepClearRect[];
  /** The capture rule hides her. */
  readonly captureHidden: boolean;
  /** She was hidden or shown for a reason other than a capture. */
  userSetHidden(): void;
  /** `listener` hears each mouse press of the user's, at the pointer in C3 global points, until the returned function is called. */
  onMouseDown(listener: (at: { x: number; y: number }) => void): () => void;
  /** A mouse button is down. */
  readonly buttonsDown: boolean;
  stop(): void;
}

/** `helper` for a test run whose own window she is to meet: of the desktop it tells where the displays and the windows of `pid` are,
 *  and refuses every read of other windows, controls and input. */
export function windowsOnlyOf(helper: HelperPort, pid: number): HelperPort {
  return { request: (op, params, ...rest) => op === 'windows.list' ? helper.request(op, { ...params, pid }, ...rest)
    : op === 'screens.list' || op === 'workspace.watch' || op === 'windows.nudge' ? helper.request(op, params, ...rest)
      : Promise.resolve({ ok: false, error: { code: 'permission_denied', message: 'a test run' } }) };
}

export function shellWatchers(o: WatcherOptions): ShellWatchers {
  const y = traits().helperY;
  const link = o.link;
  /** SurfaceSource's, while a renderer is linked. */
  let surfaceTick: { ms: number; fn: () => void } | null = null;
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
    surfaceTick = { ms, fn };
    syncClock();
    return () => {
      surfaceTick = null;
      syncClock();
    };
  };
  const surfaces = new SurfaceSource({
    helper: o.helper, workspace: o.workspace, link, cursor: readCursor, ownPids: o.ownPids,
    systemPaused: () => o.attention()?.systemPaused ?? false, helperY: y,
    pointerDown: () => mouse.press !== null, press: () => mouse.press,
    windowScene: o.windowScene, now: () => performance.now(), every: sharedEvery, log: o.linkLog,
  });
  let rects: KeepClearRect[] = [];
  const giveWay = new GiveWay({
    helper: o.helper, workspace: o.workspace, ownPids: o.ownPids, reflex: () => o.attention()?.reflex ?? null,
    keepClear: (next) => { rects = next; },
    // A fullscreen app is given way to, not hidden from.
    hideOnScreenCapture: () => !traits().rendererExcludesCapture && captureMode(o.saved() ?? {}, shellPlatform()) === 'always',
    avatarHidden: o.avatarHidden, collaborating: o.collaborating, systemPaused: () => o.attention()?.systemPaused ?? false,
    setHidden: (hidden, reason) => {
      o.setHidden(hidden, reason);
      syncClock();
    },
    log: (line) => o.linkLog(`HOSTLINK ${line}`), helperY: y, mainHeight: o.mainHeight, unitAt: o.unitAt,
  });
  const unlisten = link.on((e) => {
    if (e.kind === 'hello' || e.kind === 'lost') {
      pausedFlushed = false;
      syncClock();
      syncMouseDemand();
    } else if (e.kind === 'message' && (e.message.type === 'hit_capsules' || e.message.type === 'window_frame')) syncClock();
  });
  const unwatchWorkspace = o.workspace.subscribe(() => syncClock());
  const mouse = new MouseDowns({ helper: o.helper, inputTime: o.inputTime, log: o.log,
    fromHelper: (point) => ({ x: point.x, y: y(point.y, 0, o.mainHeight()) }) });
  let outsideListeners = 0;
  function syncMouseDemand(): void {
    mouse.setWanted(link.hello !== null || outsideListeners > 0);
  }
  syncMouseDemand();
  function runSharedTick(): void {
    if (ticking) return;
    const paused = isPaused();
    if (paused && pausedFlushed) {
      stopClock();
      return;
    }
    ticking = true;
    let cached: { x: number; y: number } | null = null;
    readCachedCursor = () => (cached ??= o.cursor());
    try {
      surfaceTick?.fn();
    } finally {
      readCachedCursor = null;
      ticking = false;
    }
    if (paused) {
      pausedFlushed = true;
      stopClock();
    } else {
      pausedFlushed = false;
    }
  }
  function syncClock(): void {
    if (surfaceTick === null) {
      stopClock();
      return;
    }
    const paused = isPaused();
    if (!paused) {
      pausedFlushed = false;
      clockCancel ??= every(surfaceTick.ms, runSharedTick);
      return;
    }
    if (!pausedFlushed) runSharedTick();
    stopClock();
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
      giveWay.event(name, data);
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
    keepClear: (fromC3) => rects.map((k) => ({ kind: k.kind, frame: fromC3(k.frame) })),
    get captureHidden() { return giveWay.captureHidden; },
    userSetHidden: () => {
      giveWay.userSetHidden();
      syncClock();
    },
    onMouseDown(listener) {
      outsideListeners += 1;
      syncMouseDemand();
      const cancel = mouse.on(listener);
      return () => {
        cancel();
        outsideListeners -= 1;
        syncMouseDemand();
      };
    },
    get buttonsDown() { return mouse.press !== null; },
    get covers() { return surfaces.covers; },
    stop() {
      surfaceTick = null;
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
  log(line: string): void;
  /** Tests drive the timers. */
  clock?: { every(ms: number, fn: () => void): () => void };
}

interface ShellRecorders {
  settingsChanged(): void;
  helper(running: boolean): void;
  event(name: string, data: Record<string, unknown>): void;
  sampled(s: AttentionSample): void;
  agentd(running: boolean): void;
  /** AttentionPorts.onIntake: it gathers only while it is on. */
  intake(on: boolean): void;
  stop(): void;
}

export function shellRecorders(o: RecorderOptions): ShellRecorders {
  const clock = o.clock ?? { every };
  const timeline = new TimelineRecorder({
    helper: o.helper, axWatch: o.axWatch, workspace: o.workspace,
    post: async (body) => {
      try {
        return (await o.agentd.request('POST', '/context/timeline', body)).status;
      } catch (e) {
        slip(e);
        return 0;
      }
    },
    blacklist: () => o.blacklist.rules(),
    policy: (): TimelinePolicy => {
      const s = o.saved();
      if (s === null) return DEFAULT_TIMELINE_POLICY;
      return { allowText: s.share_screen_text === true, allowTypedText: s.share_typed_text === true, senseCounts: s.sense_input_counts !== false };
    },
    ownPids: o.ownPids, now: Date.now, every: clock.every, log: o.log,
  });
  return {
    settingsChanged() {
      // This notification precedes agentd() when the same save also turns off Screen Awareness.
      if (!o.plan().has('timeline')) timeline.stop();
      timeline.settingsChanged();
    },
    helper: (running) => timeline.helper(running),
    event: (name, data) => timeline.event(name, data),
    sampled: (s) => timeline.update(s),
    agentd(running) {
      if (running && o.plan().has('timeline')) timeline.start();
      else timeline.stop();
    },
    intake: (on) => timeline.intake(on),
    stop: () => timeline.stop(),
  };
}
