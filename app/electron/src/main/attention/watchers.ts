// The surface source and the give-way loop (the core's), turning toward the user's focus, and apart from them the
// activity and timeline recorders, as index.ts starts them. The user's mouse presses (mouse-downs.ts) feed keep_clear's
// `control` and `near_clicks` and `near_clicks_10s`, and FocusVisibility hides her in the window viewport.
// All of them read the user's windows or input, so `--no-attention` starts none of them.
import { join } from 'node:path';
import { type ActivityPolicy, DEFAULT_POLICY } from '../../common/activity.ts';
import { appKitY, type AttentionSample, type HelperY, helperY, type Rect as HelperRect, type ReflexState, toAppKit } from '../../common/attention.ts';
import { type Box, boxIntersection, type Capsule, capsuleHit, capsulesBox, CURSOR, readCapsules } from '../../common/c3.ts';
import { COVER } from '../../common/surfaces.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { FocusSide } from '../../common/focus-side.ts';
import { FocusVisibility } from '../../common/focus-visibility.ts';
import { ControlTargets, gap, KEEP_CLEAR, type KeepClearRect, NearClickCells, NearClickCount } from '../../common/keepclear.ts';
import type { Rect } from '../../common/placement.ts';
import type { Subsystem } from '../../common/plugins.ts';
import type { HelperAnswer } from '../../common/push-to-talk.ts';
import { DEFAULT_TIMELINE_POLICY, type TimelinePolicy } from '../../common/timeline.ts';
import { startActivity } from '../activity/recorder.ts';
import type { AxWatchMux } from './ax-watch.ts';
import { startGiveWay } from '../give-way/loop.ts';
import { WorkspaceWatch } from '../helper/workspace.ts';
import type { SurfaceTrackEvent } from '../renderer/link.ts';
import { type SurfaceLink, type SurfacePorts, startSurfaces } from '../surfaces/source.ts';
import { TimelineRecorder } from '../timeline/recorder.ts';
import { BlacklistFile } from './blacklist.ts';
import { MouseDowns } from './mouse-downs.ts';
import { NO_ANSWER, type UserAnswer } from './sampler.ts';

/** The link's tick, which runs FocusVisibility and the `control` hover. */
const TICK_MS = 1000 / 60;

/** C3's y of the helper's coordinates on each platform. */
export function helperYFor(platform: 'mac' | 'windows'): HelperY {
  return platform === 'mac' ? appKitY : helperY;
}

/** HostLink options: `surfaces`, `opacity` and `layering` (for `onSurfaceTrack`) and `pass_through` go in the hello only
 *  when the surface source runs. */
export function surfaceLinkOptions(argv: readonly string[], track: (e: SurfaceTrackEvent) => void):
  { onSurfaceTrack?: (e: SurfaceTrackEvent) => void; offers?: 'pass_through'[] } {
  return argv.includes('--no-attention') ? {} : { onSurfaceTrack: track, offers: ['pass_through'] };
}

export interface WatcherOptions {
  argv: readonly string[];
  platform: 'mac' | 'windows';
  helper: { request(op: string, params?: Record<string, unknown>): Promise<HelperAnswer> };
  /** Shared `workspace.watch` broadcaster; local broadcaster used if omitted. */
  workspace?: WorkspaceWatch;
  link: SurfaceLink & { sendAttentionSide(source: string, kind: string, side: string): boolean; readonly lastCursorHit: boolean };
  /** config.json as saved now; null when it is missing or not an object. */
  saved(): Record<string, unknown> | null;
  /** The pointer in C3 global points. */
  cursor(): { x: number; y: number };
  /** This shell's processes (main and helper). */
  ownPids(): readonly number[];
  /** The attention sampler; null without one. */
  attention(): { readonly reflex: ReflexState | null; readonly systemPaused: boolean; readonly frontFullscreen: boolean;
    readonly user: UserAnswer } | null;
  /** Seconds since the last input. */
  keyIdle(): number;
  reduceMotion?(): boolean;
  reportWindowClimb?: SurfacePorts['reportWindowClimb'];
  /** She is hidden, for any reason. */
  avatarHidden(): boolean;
  /** setAvatarHidden with the fullscreen rule's reason. */
  setHidden(hidden: boolean, reason: 'fullscreen' | 'fullscreen_exit'): void;
  /** FocusVisibility's hide or show (HostLink's `set_visible`), which is not the user's:
   *  the caller does not call userSetHidden for it. Without it FocusVisibility does not run. */
  setFocusHidden?(hidden: boolean): void;
  /** The companion log and the hostlink log. */
  log(line: string): void;
  linkLog(line: string): void;
  /** shellPlan of the plug-ins agentd runs with, read at each use: without `focusTurn` she never turns to the focus. */
  plan(): ReadonlySet<Subsystem>;
  /** ObservationControl.state (`pausedUntil` in epoch milliseconds); without it she never turns to the focus. */
  observation?(): { readonly meeting: boolean; readonly pausedUntil: number | null } | null;
  /** The main display's height, for the front window's bounds; without it she never turns to the focus. */
  mainHeight?(): number | null;
  /** Epoch milliseconds; Date.now when absent. */
  wall?(): number;
  /** Tests drive the timers; monotonic milliseconds for the surfaces. */
  clock?: { now(): number; every(ms: number, fn: () => void): () => void };
}

export interface ShellWatchers {
  /** The helper said hello (true) or went (false). */
  helper(running: boolean): void;
  event(name: string, data: Record<string, unknown>): void;
  /** Each attention sample (AttentionSampler.onSample). */
  sampled(s: AttentionSample, freshWorkspace?: boolean): void;
  /** LinkOptions.onSurfaceTrack. */
  track(e: SurfaceTrackEvent): void;
  /** The user's screen targets as last read, taken into the placement space by `fromC3`. */
  keepClear(fromC3: (r: Rect) => Rect): KeepClearRect[];
  /** The attention sampler's last sample is fullscreen. */
  readonly frontFullscreen: boolean;
  /** The fullscreen rule hides her. */
  readonly fullscreenHidden: boolean;
  /** She was hidden or shown for a reason other than fullscreen. */
  userSetHidden(): void;
  /** `listener` hears each mouse press of the user's, at the pointer in C3 global points, until the returned function is called. */
  onMouseDown(listener: (at: { x: number; y: number }) => void): () => void;
  /** HostLink.cursorState.nearClicks10s, for the attention sampler's `near_clicks_10s`. */
  nearClicks10s(): number;
  /** HostLink.buttonsDown: a button is down, or with a helper that sends no `mouse_up` a press came since the last tick. */
  readonly buttonsDown: boolean;
  stop(): void;
}

const every = (ms: number, fn: () => void) => {
  const timer = setInterval(fn, ms);
  return () => clearInterval(timer);
};

/** The surfaces, give-way and the focus turn, idle until the helper says hello; null with `--no-attention`. */
export function shellWatchers(o: WatcherOptions): ShellWatchers | null {
  if (o.argv.includes('--no-attention')) return null;
  const clock = o.clock ?? { now: () => performance.now(), every };
  const y = helperYFor(o.platform);
  const stayInPlace = () => {
    const s = o.saved();
    return s?.stay_mode === 'stay' || s?.framing === 'bust';
  };
  const seconds = () => clock.now() / 1000;
  let playChecked = -Infinity, playEnabled = true;
  function desktopPlay(): boolean {
    const t = seconds();
    if (t >= playChecked + 0.5) {
      const settings = o.saved();
      playEnabled = settings?.desktop_window_depth !== false && settings?.scene_mode !== 'box' && settings?.scene_mode !== 'stage';
      playChecked = t;
    }
    return playEnabled;
  }
  const user = () => o.attention()?.user ?? NO_ANSWER;
  const link = o.link;
  // HostLink.Connection's: new at each hello.
  let visibility = new FocusVisibility();
  let controls = new ControlTargets();
  let cells = new NearClickCells();
  /** The rects of the latest `pass_through`, the `control` source's. */
  let passThrough: readonly Box[] = [];
  const kinematics = new NearClickCount();
  // While FocusVisibility hides her, coverage checks still use her last body bounds.
  const surfaceLink: SurfaceLink = {
    get hello() { return link.hello; },
    get capabilities() { return link.capabilities; },
    get hidden() { return link.hidden && !visibility.hidden; },
    on: (listener) => link.on((e) => {
      if (visibility.hidden && e.kind === 'message' && e.message.type === 'hit_capsules' && readCapsules(e.message.capsules).length === 0) return;
      listener(e);
    }),
    sendSurfaces: (seq, windows) => link.sendSurfaces(seq, windows),
    sendSurface: (s) => link.sendSurface(s),
    sendCovered: (w) => link.sendCovered(w),
    sendPassThrough: (rects) => link.sendPassThrough(rects),
    sendWindowPlay: (pose) => link.sendWindowPlay?.(pose) ?? false,
    setHitExclusions: (rects) => {
      passThrough = rects.passThrough;
      return link.setHitExclusions(rects);
    },
    cursorMoved: () => link.cursorMoved(),
  };
  const workspace = o.workspace ?? new WorkspaceWatch(o.helper);
  const surfaces = startSurfaces({
    helper: o.helper, workspace, eventDriven: o.workspace !== undefined, link: surfaceLink, cursor: o.cursor, ownPids: o.ownPids, keyIdle: o.keyIdle,
    systemPaused: () => o.attention()?.systemPaused ?? false, stayInPlace, helperY: y,
    desktopPlay, reduceMotion: () => o.reduceMotion?.() ?? false, pointerDown: () => mouse.buttonsDown, allowWindowPush: () => o.saved()?.allow_window_push === true,
    ...(o.reportWindowClimb && { reportWindowClimb: o.reportWindowClimb }), now: clock.now, every: clock.every, log: o.linkLog,
  });
  let rects: KeepClearRect[] = [];
  const giveWay = startGiveWay({
    helper: o.helper, workspace, eventDriven: o.workspace !== undefined, ownPids: o.ownPids, reflex: () => o.attention()?.reflex ?? null,
    keepClear: (next) => { rects = next; },
    covered: () => surfaces.isCovered,
    // On Windows efw keeps her out of captures itself.
    fullscreenBehavior: () => { const v = o.saved()?.fullscreen_behavior; return typeof v === 'string' ? v : 'hide'; },
    hideOnScreenCapture: () => o.platform === 'mac' && o.saved()?.hide_on_screen_capture !== false,
    // HostLink.sendSetVisible: any hide or show but FocusVisibility's own cancels its pending change.
    avatarHidden: o.avatarHidden, systemPaused: () => o.attention()?.systemPaused ?? false,
    setHidden: (hidden, reason) => { visibility.manual(seconds()); o.setHidden(hidden, reason); }, every: clock.every, log: (line) => o.linkLog(`HOSTLINK ${line}`), helperY: y,
  });
  // HostLink.avatarBodySample's frame: the bounds of this avatar's latest `hit_capsules` in global points. `at` is when they
  // came (seconds), `focusBody` her last body in global points.
  let avatar: { capsules: Box | null; list: Capsule[]; at: number | null; global: boolean; frame: Box | null; viewport: unknown;
    dragging: boolean; focusBody: Box | null } | null = null;
  let cancelTick: (() => void) | null = null;
  const unlisten = link.on((e) => {
    if (e.kind === 'hello') {
      avatar = { capsules: null, list: [], at: null, global: false, frame: null, viewport: null, dragging: false, focusBody: null };
      visibility = new FocusVisibility();
      controls = new ControlTargets();
      cells = new NearClickCells();
      passThrough = [];
      cancelTick ??= clock.every(TICK_MS, tick);
      syncMouseDemand();
    } else if (e.kind === 'lost') {
      cancelTick?.();
      cancelTick = null;
      if (!visibility.hidden) avatar = null;
      syncMouseDemand();
    } else if (e.kind === 'message' && avatar && e.message.type === 'hit_capsules') {
      avatar.list = readCapsules(e.message.capsules);
      avatar.capsules = capsulesBox(avatar.list);
      avatar.at = seconds();
      avatar.global = e.message.space === 'global';
    } else if (e.kind === 'message' && avatar && e.message.type === 'window_frame') {
      const f = e.message.frame as Record<string, number>;
      avatar.frame = { x: f.x!, y: f.y!, w: f.w!, h: f.h! };
      avatar.viewport = e.message.viewport;
    } else if (e.kind === 'message' && avatar && e.message.type === 'drag') {
      if (e.message.phase === 'begin') avatar.dragging = true;
      if (e.message.phase === 'end') avatar.dragging = false;
    }
  });
  const bodyBox = (): Box | null => {
    const b = avatar?.capsules, origin = avatar?.global ? { x: 0, y: 0 } : avatar?.frame;
    return b && origin ? { x: b.x + origin.x, y: b.y + origin.y, w: b.w, h: b.h } : null;
  };
  const body = (): HelperRect | null => {
    const b = bodyBox();
    return b && { x: b.x, y: b.y, width: b.w, height: b.h };
  };
  /** HostLink.body's hit: global point `g` is on her capsules. */
  const hitAt = (g: { x: number; y: number }): boolean => {
    const origin = avatar?.global ? { x: 0, y: 0 } : avatar?.frame;
    return !!origin && capsuleHit({ x: g.x - origin.x, y: g.y - origin.y }, avatar!.list);
  };
  /** A press since the last tick, and `buttonsDown()` with mouse.buttonsDown. */
  let pressed = false;
  const mouse = new MouseDowns({ helper: o.helper, cursor: o.cursor, now: seconds, log: o.log });
  let outsideListeners = 0;
  function syncMouseDemand(): void {
    if (o.workspace) mouse.setWanted(link.hello !== null || outsideListeners > 0);
  }
  syncMouseDemand();
  // A press is also a near click.
  mouse.on((at, ts) => {
    pressed = true;
    const box = bodyBox();
    kinematics.click(ts, at, box, hitAt(at));
    if (avatar?.frame && link.capabilities.includes('keep_clear') && !link.lastCursorHit && box !== null
      && gap({ ...at, w: 0, h: 0 }, box) <= KEEP_CLEAR.near) cells.record(at, ts);
  });
  function tick(): void {
    const a = avatar, press = pressed;
    pressed = false;
    if (!a || (o.attention()?.systemPaused ?? false)) return;
    const now = seconds();
    a.focusBody = bodyBox() ?? a.focusBody;
    if (o.setFocusHidden && a.viewport === 'window' && a.focusBody && (!link.hidden || visibility.hidden)) {
      const hovering = !link.hidden && a.at !== null && now - a.at <= CURSOR.fresh && hitAt(o.cursor());
      const visible = visibility.update(surfaces.isCovered, now, a.dragging || press || mouse.buttonsDown || hovering);
      if (visible !== null) {
        o.setFocusHidden(!visible);
        link.cursorMoved();
      }
    }
    if (!link.hidden && a.frame && link.capabilities.includes('keep_clear')) controls.update(o.cursor(), passThrough, press, now);
  }
  const wall = o.wall ?? Date.now;
  /** The focus turn's gate: a manual or detected meeting, or agentd putting her offstage, stops it as a pause does. */
  const observing = () => {
    const s = o.observation?.() ?? null, u = user();
    return s !== null && o.plan().has('focusTurn') && !s.meeting && u.doing !== 'meeting' && u.stage !== 'offstage'
      && (s.pausedUntil === null || s.pausedUntil <= wall());
  };
  const focus = new FocusSide();
  /** The answer's `typing` at the last sample. */
  let typed = false;
  const focusSampled = (s: AttentionSample) => {
    const typing = user().typing, began = typing && !typed;
    typed = typing;
    if (!observing() || s.locked || s.asleep || s.secureInput || s.frontIncognito === true) {
      focus.sample(null, null, null, s.ts);
      return;
    }
    const mainHeight = o.mainHeight?.() ?? null;
    const frame = s.frontBounds && mainHeight !== null ? toAppKit(s.frontBounds, mainHeight, y) : null;
    focus.sample(s.front?.windowId ?? null, frame, body(), s.ts, (side) => o.link.sendAttentionSide('focus', 'window', side));
    if (began) focus.typing(s.ts, (side) => o.link.sendAttentionSide('focus', 'typing', side));
  };
  return {
    helper(running) {
      surfaces.helper(running);
      giveWay.helper(running);
      mouse.helper(running);
    },
    event(name, data) {
      if (!o.workspace) workspace.event(name, data);
      surfaces.event(name, data);
      giveWay.event(name, data);
      mouse.event(name, data);
    },
    sampled(s, freshWorkspace = true) {
      giveWay.sampled(s, freshWorkspace);
      focusSampled(s);
      surfaces.sampled(s, freshWorkspace);
      const b = avatar?.focusBody ?? null;
      const mainHeight = o.mainHeight?.() ?? null;
      if (visibility.hidden && b && !s.locked && !s.asleep && mainHeight !== null) {
        const r = s.frontBounds ? toAppKit(s.frontBounds, mainHeight, y) : null;
        const overlap = r && boxIntersection(b, { x: r.x, y: r.y, w: r.width, h: r.height });
        const covered = overlap !== null && overlap.w * overlap.h >= b.w * b.h * COVER.leaveFraction;
        if (visibility.update(covered, seconds(), false) === true) o.setFocusHidden?.(false);
      }
    },
    track: (e) => surfaces.track(e),
    // The screen targets, then the controls, then the near click cells.
    keepClear: (fromC3) => [...rects, ...controls.rects.map((frame) => ({ kind: 'control' as const, frame })),
      ...cells.rects(seconds()).map((frame) => ({ kind: 'near_clicks' as const, frame }))].map((k) => ({ kind: k.kind, frame: fromC3(k.frame) })),
    get frontFullscreen() { return o.attention()?.frontFullscreen ?? false; },
    get fullscreenHidden() { return giveWay.fullscreenHidden; },
    userSetHidden: () => {
      visibility.manual(seconds());
      giveWay.userSetHidden();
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
      cancelTick?.();
      mouse.setWanted(false);
      unlisten();
      giveWay.stop();
      surfaces.stop();
    },
  };
}

export interface RecorderOptions {
  argv: readonly string[];
  helper: WatcherOptions['helper'];
  /** Shared `ax.watch` mux. */
  axWatch?: AxWatchMux;
  /** Shared `workspace.watch` broadcaster. */
  workspace?: WorkspaceWatch;
  /** Shared blacklist file; created if omitted. */
  blacklist?: BlacklistFile;
  agentd: Pick<AgentdApi, 'request'>;
  /** `agentd_state_dir`, which holds blacklist.json. */
  agentdStateDir: string;
  /** config.json as saved now; null when it is missing or not an object. */
  saved(): Record<string, unknown> | null;
  ownPids(): readonly number[];
  /** shellPlan of the plug-ins agentd runs with, read each time agentd starts. */
  plan(): ReadonlySet<Subsystem>;
  log(line: string): void;
  /** Tests drive the timers. */
  clock?: { every(ms: number, fn: () => void): () => void };
}

export interface ShellRecorders {
  /** The helper said hello (true) or went (false). */
  helper(running: boolean): void;
  event(name: string, data: Record<string, unknown>): void;
  /** Each attention sample (AttentionSampler.onSample). */
  sampled(s: AttentionSample): void;
  /** Each recorder runs while agentd runs with its subsystem in `plan`. */
  agentd(running: boolean): void;
  stop(): void;
}

/** The activity and timeline recorders, idle until agentd runs; null with `--no-attention`. */
export function shellRecorders(o: RecorderOptions): ShellRecorders | null {
  if (o.argv.includes('--no-attention')) return null;
  const clock = o.clock ?? { every };
  const blacklist = o.blacklist ?? new BlacklistFile(join(o.agentdStateDir, 'blacklist.json'));
  const timeline = new TimelineRecorder({
    helper: o.helper,
    post: async (body) => {
      try {
        return (await o.agentd.request('POST', '/context/timeline', body)).status;
      } catch {
        return 0;
      }
    },
    blacklist: () => blacklist.rules(),
    policy: (): TimelinePolicy => {
      const s = o.saved();
      if (s === null) return DEFAULT_TIMELINE_POLICY;
      return { allowActions: s.share_actions === true, allowWindowText: s.share_window_text === true,
        allowTypedText: s.share_typed_text === true, redact: s.redact_sensitive !== false };
    },
    ownPids: o.ownPids, now: Date.now, every: clock.every, log: o.log,
  });
  const activity = startActivity({
    helper: o.helper,
    ...(o.axWatch && { axWatch: o.axWatch }),
    ...(o.workspace && { workspace: o.workspace }),
    post: async (body) => {
      try {
        return (await o.agentd.request('POST', '/context/events', body)).status;
      } catch {
        return 0;
      }
    },
    blacklist: () => blacklist.rules(),
    // The default policy without saved settings.
    policy: (): ActivityPolicy => {
      const s = o.saved();
      if (s === null) return DEFAULT_POLICY;
      return { allowTypedText: s.share_typed_text === true, senseCounts: s.sense_input_counts !== false, redact: s.redact_sensitive !== false };
    },
    ownPids: o.ownPids, now: Date.now, every: clock.every, log: o.log, timeline: (e) => timeline.mirror(e),
  });
  return {
    helper: (running) => activity.helper(running),
    event(name, data) {
      activity.event(name, data);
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
