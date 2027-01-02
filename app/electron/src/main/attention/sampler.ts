// Window and focus events refresh the desktop snapshot. A separate presence beat carries counters and media signals.
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';
import {
  type AttentionSample, AttentionSleepState, type BlacklistRules, browserAsks, browserState, CallMic, CaptureTracker,
  coarseBeat, composeSample, InputActivity, type HelperY, type PresenceEdge, PresenceEdges, type RawAttention, type Rect,
  Reflex, type ReflexState, sampleKnown, windowPart,
} from '../../common/attention.ts';
import type { HelperAnswer, HelperPort } from '../../common/push-to-talk.ts';
import { traits } from '../platform/index.ts';
import type { C12Screen } from '../../common/ops.generated.ts';
import type { AxWatchMux } from './ax-watch.ts';
import type { WorkspaceWatch } from '../helper/workspace.ts';

const SIGNALS_MS = 2000;
/** The lock poll while the screen is locked or asleep. */
const PAUSED_MS = 15_000;
const WINDOW_EVENT_DEBOUNCE_MS = 120;
const MEDIA_MAX_AGE_MS = 2 * SIGNALS_MS;
/** Failed coarse answers in a row after which reading stops until agentd answers again. */
const COARSE_FAILS_PAUSE = 3;
/** A read of the helper sent sooner than this after a presence edge may predate it, so it does not overrule it. */
const SETTLE_MS = 2000;
type MediaSignals = Pick<RawAttention, 'audio_clients' | 'camera_active' | 'mic_active' | 'video_pids' | 'front_gpu_busy' | 'capture_indicator'>;
const SLEEP_EDGES = new Map<unknown, { system: boolean } | { display: boolean }>([['sleep', { system: true }], ['wake', { system: false }],
  ['display_sleep', { display: true }], ['display_wake', { display: false }]]);
const WATCHED = ['focus', 'window', 'title', 'geometry'];

/** C6 `POST /user/coarse`'s answer: agentd's judgment of the user after the beat. */
export interface UserAnswer {
  presence: string;
  /** user_now's `doing`: sharing, meeting, gaming, watching, coding, typing, reading, away or other. */
  doing: string;
  absence: { id: string; since: number } | null;
  /** agentd's screen intake is off: 免打扰 is on, or it knows that she is hidden. */
  paused: boolean;
}

/** What every consumer reads while there is no answer (agentd not up, or the last POST failed, which keeps `paused`). */
export const NO_ANSWER: UserAnswer = Object.freeze({ presence: 'present', doing: 'other', absence: null, paused: false });

/** The answer, or null when a field is missing or of another type. */
function decodeAnswer(v: unknown): UserAnswer | null {
  const o = asObject(v), a = asObject(o?.absence);
  if (!o || typeof o.presence !== 'string' || typeof o.doing !== 'string' || typeof o.paused !== 'boolean'
    || (o.absence !== null && (typeof a?.id !== 'string' || typeof a.since !== 'number'))) return null;
  return { presence: o.presence, doing: o.doing, absence: a as UserAnswer['absence'], paused: o.paused };
}

export interface AttentionPorts {
  helper: HelperPort;
  workspace: WorkspaceWatch;
  axWatch: AxWatchMux;
  /** Read at each beat: whether the media probes (`include_media`, `include_audio`) run. */
  media(): boolean;
  /** `POST /user/coarse`; the HTTP status (0 when agentd could not be reached) and the JSON body. */
  post(body: Record<string, unknown>): Promise<{ status: number; body: unknown }>;
  /** Read at each beat: screen awareness is on, so the sample reads titles, the browser tab and the audio apps, and the beat carries its
   *  `window` part. */
  aware(): boolean;
  /** She is hidden: nothing is read, whatever agentd answers. A change is followed by `refresh`. */
  hidden(): boolean;
  blacklist(): BlacklistRules;
  sensesInput(): boolean;
  ownPids(): readonly number[];
  /** Whether the push-to-talk key is held; null without push-to-talk. */
  userSpeaking(): boolean | null;
  /** Our own screen capture lights the capture indicator. */
  ownCaptureRecent(): boolean;
  /** Unix milliseconds. */
  now(): number;
  every(ms: number, fn: () => void): () => void;
  after(ms: number, fn: () => void): () => void;
  log(line: string): void;
  onSample(sample: AttentionSample, freshWorkspace: boolean): void;
  /** At once each time `reading` changes; it starts false. */
  onIntake(on: boolean): void;
  /** True when the screen locks or the display or system sleeps, false once unlocked and awake. */
  onSystemPaused(paused: boolean): void;
  /** The reflex rect's C3 y (`helperYFor`). */
  helperY: HelperY;
}

export class AttentionSampler {
  private readonly ports: AttentionPorts;
  private readonly edges = new PresenceEdges();
  private readonly sleepState = new AttentionSleepState();
  private inputActivity = new InputActivity();
  private readonly capture = new CaptureTracker();
  private readonly callMic = new CallMic();
  /** Browsers whose Automation grant this run asked for. */
  private readonly askedAutomation = new Set<string>();
  private readonly reflexes: Reflex;
  /** Kept until a POST that carried the first one succeeded. */
  private pendingEdges: PresenceEdge[] = [];
  /** agentd runs: the beats go out unless paused. */
  private running = false;
  /** The beats' timer, or while paused the lock poll's. */
  private stopTimer: (() => void) | null = null;
  // Edges from either source apply at once; a settled read of the helper's lock overrules the recorded lock, and sleep
  // ends on a wake from either source, a helper hello or input the helper saw.
  private locked = false;
  private paused = false;
  /** `now()` of the last presence edge. */
  private edgeAt = -Infinity;
  /** The last settled poll's `idle_s` since the last presence edge. */
  private polledIdle: number | null = null;
  private sending = false;
  private polling = false;
  private last: AttentionSample | null = null;
  private answer: UserAnswer | null = null;
  /** `reading` as `onIntake` last told it. */
  private toldReading = false;
  /** Unix ms of the last microphone read that `othersRecord` and agentd's answer both know of. */
  checkedAt = 0;
  private reflexValue: ReflexState | null = null;
  private loggedFailure: string | null = null;
  private loggedCoarse: number | null = null;
  private coarseFails = 0;
  /** Bumped by `pauseIntake`. */
  private pauseMark = 0;
  /** `presence.watch` answered; after a restart the supervisor asks for it again. */
  private presenceWatched = false;
  private workspaceDirty = true;
  private workspaceRevision = 0;
  private helperGeneration = 0;
  private beatGeneration = 0;
  private workspaceSample: RawAttention | null = null;
  /** `workspaceSample` was read with titles. */
  private workspaceTitled = false;
  /** `ts`: the helper's time of the read, which beats that reuse the signals judge them by. */
  private mediaSample: { signals: MediaSignals; frontPid: number | null; at: number; ts: number; own: boolean } | null = null;
  /** When the capture indicator was last read without a capture of ours lighting it, Unix ms; null where it never can. */
  indicatorRead: number | null = null;
  private mediaDue = false;
  private workspaceTimer: (() => void) | null = null;
  private videoRect: Rect | null = null;
  private videoActive = false;
  private videoScrolls: number | null = null;
  private cachedScreens: C12Screen[] | null = null;
  private cachedTab: { key: string; at: number; reply: HelperAnswer<'browser.front_tab'> } | null = null;

  constructor(ports: AttentionPorts) {
    this.ports = ports;
    this.reflexes = new Reflex(ports.helperY);
    ports.axWatch.pause(true);
  }

  /** The last beat's sample. */
  get lastSample(): AttentionSample | null {
    return this.last;
  }

  /** agentd's last `/user/coarse` answer; NO_ANSWER before the first and while agentd is down, and after a failed POST but
   *  with the last answer's `paused`. */
  get user(): UserAnswer {
    return this.answer ?? NO_ANSWER;
  }

  /** She is shown and agentd's last answer says its screen intake is on: only then are titles read, the AX watch installed
   *  and the recorders run. */
  get reading(): boolean {
    return this.answer !== null && !this.answer.paused && !this.ports.hidden();
  }

  /** The shell saw agentd's screen intake pause (免打扰 is on): reading stops now, not at the next answer. */
  pauseIntake(): void {
    // Bumped before any answer too: the first answer may come to a beat sent before the pause.
    this.pauseMark += 1;
    if (!this.reading) return;
    this.setAnswer({ ...this.answer!, paused: true });
  }

  private setAnswer(answer: UserAnswer | null): void {
    this.answer = answer;
    this.tellReading();
  }

  private tellReading(): void {
    const was = this.toldReading;
    if (this.reading === was) return;
    this.toldReading = !was;
    this.ports.axWatch.pause(was);
    if (was) void this.ports.axWatch.set('attention', null);
    else this.workspaceDirty = true;
    this.ports.onIntake(!was);
  }

  /** The front window's pid and id read once now, without titles, for an ask of the user's own while not `reading`; the
   *  beats, the last sample and the AX watch stay as they are. null when the helper gives none. */
  async frontNow(): Promise<{ pid: number; windowId: number | null } | null> {
    const reply = await this.ports.helper.request('attention.sample', {
      signals_only: false, include_titles: false, include_input: false, include_audio: false, include_media: false,
    });
    const front = reply.ok ? reply.result.front : null;
    return front && { pid: front.pid, windowId: front.window?.window_id ?? null };
  }

  /** The front window covers a whole display. */
  get frontFullscreen(): boolean {
    return this.last?.fullscreen === true;
  }

  /** The front app's video or game rect in C3 global points, set at each beat. */
  get reflex(): ReflexState | null {
    return this.reflexValue;
  }

  /** Another program uses a microphone. */
  get othersRecord(): boolean {
    return this.callMic.others;
  }

  /** Locked or asleep. */
  get systemPaused(): boolean {
    return this.paused;
  }

  /** The helper said hello (true) or went (false). Its counters and sleep state go with it. */
  helper(running: boolean): void {
    const helperGeneration = ++this.helperGeneration;
    this.beatGeneration += 1;
    this.cachedScreens = null;
    this.cachedTab = null;
    this.workspaceSample = null;
    this.mediaSample = null;
    this.workspaceDirty = true;
    if (!running) return;
    void this.ports.workspace.ensure().then(() => this.refresh());
    // A new helper counts input from zero; the deltas start over.
    this.inputActivity = new InputActivity();
    // A helper that says hello runs on an awake machine; a wake sent while none was running is lost. The lock has its poll.
    const edge = this.sleepState.update({ system: false, display: false });
    if (edge !== null) this.presence(edge, 'wake', 'hello');
    if (this.presenceWatched) return;
    void this.ports.helper.request('presence.watch', { enabled: true }).then((r) => {
      if (helperGeneration !== this.helperGeneration) return;
      if (r.ok) this.presenceWatched = true;
      else this.ports.log(`ATTENTION presence.watch failed code=${r.error.code}`);
    });
  }

  /** Beats while agentd runs. */
  agentd(running: boolean): void {
    if (running === this.running) return;
    this.running = running;
    this.schedule();
    if (running) return this.refresh();
    this.beatGeneration += 1;
    this.workspaceTimer?.();
    this.workspaceTimer = null;
    this.workspaceDirty = true;
    this.workspaceSample = null;
    this.mediaSample = null;
    this.mediaDue = false;
    this.pendingEdges = [];
    this.setAnswer(null);
  }

  private schedule(): void {
    this.stopTimer?.();
    this.stopTimer = this.paused ? this.ports.every(PAUSED_MS, () => { void this.pollLock(); })
      : this.running ? this.ports.every(SIGNALS_MS, () => this.tick(true)) : null;
  }

  /** Host `powerMonitor` lock/unlock signal alongside helper `presence.watch`. */
  setSystemLock(locked: boolean): void {
    this.presence(locked ? 'lock' : 'unlock', locked ? 'lock' : 'unlock', 'power');
  }

  /** Host `powerMonitor` suspend/resume signal alongside helper `presence.watch`; it says nothing of the display. */
  setSystemSleep(asleep: boolean): void {
    const edge = this.sleepState.update({ system: asleep });
    if (edge !== null) this.presence(edge, asleep ? 'sleep' : 'wake', 'power');
  }

  /** A helper event; `presence.edge` and `workspace.changed` are read. */
  event(name: string, data: Record<string, unknown>): void {
    if (name === 'workspace.changed') {
      if (data.reason === 'screens') this.cachedScreens = null;
      this.refresh();
      return;
    }
    if (name !== 'presence.edge') return;
    if (data.edge === 'lock' || data.edge === 'unlock') return this.presence(data.edge, data.edge, 'helper');
    const change = SLEEP_EDGES.get(data.edge), edge = change && this.sleepState.update(change);
    if (edge) this.presence(edge, String(data.edge), 'helper');
  }

  /** Reads the microphone and the camera now; `checkedAt` tells when it is known. */
  check(): void {
    if (this.running) this.tick(true);
  }

  /** Coalesce related native notifications and requests for a fresh window snapshot. */
  refresh(): void {
    this.tellReading();
    this.workspaceDirty = true;
    this.workspaceRevision += 1;
    this.cachedTab = null;
    this.queueRefresh();
  }

  /** A `title` notification that names the focused window title the last full sample read, with no read pending or in flight. */
  private titleKnown(data: Record<string, unknown>): boolean {
    const front = this.workspaceSample?.front, window = data.window as { title?: unknown } | null | undefined;
    if (data.notification !== 'title' || this.workspaceDirty || this.sending || !this.workspaceTitled || !front || front.pid !== data.pid) return false;
    // A browser's tab can change under the same window title.
    if (browserAsks(front.app_id)) return false;
    // An empty AX title is no title: the sample then shows the window's own, which can change under it.
    return typeof window?.title === 'string' && window.title !== '' && window.title === front.focused_window_title;
  }

  private queueRefresh(): void {
    if (!this.running || this.paused || this.workspaceTimer !== null) return;
    this.workspaceTimer = this.ports.after(WINDOW_EVENT_DEBOUNCE_MS, () => {
      this.workspaceTimer = null;
      this.tick();
    });
  }

  /** A beat for the edge now, or as soon as the beat in flight returns; dropped while not sending. The edge that pauses
   *  the beats still goes out. */
  private presence(edge: PresenceEdge, cause: string, by: string): void {
    this.edgeAt = this.ports.now();
    this.polledIdle = null;
    const queued = this.running && this.queueEdge(edge, this.ports.now() / 1000);
    this.pauseRendering(edge, cause, by);
    if (queued) {
      this.workspaceDirty = true;
      this.tick();
    }
  }

  private queueEdge(edge: PresenceEdge, ts: number): boolean {
    if (!this.edges.observe(edge, ts)) return false;
    this.pendingEdges.push(edge);
    return true;
  }

  /** Runs whether or not beats are being sent. */
  private pauseRendering(edge: PresenceEdge, cause: string, by: string): void {
    if (edge === 'lock' || edge === 'unlock') this.locked = edge === 'lock';
    const paused = this.locked || this.sleepState.asleep;
    if (paused === this.paused) return;
    this.paused = paused;
    this.ports.log(`ATTENTION paused=${paused} cause=${cause} by=${by}`);
    this.mediaSample = null;
    this.mediaDue = false;
    this.workspaceTimer?.();
    this.workspaceTimer = null;
    this.ports.onSystemPaused(paused);
    this.schedule();
    if (this.running && !paused) this.tick(true);
  }

  /** The edge a read of the helper's lock, sent at `sentAt`, makes: none while it agrees or is not settled. */
  private lockRead(locked: boolean, sentAt: number, by: string): PresenceEdge | null {
    if (locked === this.locked || sentAt - this.edgeAt < SETTLE_MS) return null;
    if (!locked && this.paused) this.ports.log(`ATTENTION pause cleared reason=${by}_unlocked`);
    return locked ? 'lock' : 'unlock';
  }

  /** The poll while paused: the helper has no lock-only op, so only `locked` and `idle_s` of a sample without titles,
   *  input or audio are read. */
  private async pollLock(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    const sentAt = this.ports.now();
    try {
      const reply = await this.ports.helper.request('attention.sample', { signals_only: true, include_media: false });
      if (!reply.ok || sentAt - this.edgeAt < SETTLE_MS) return;
      const idle = reply.result.idle_s;
      // Until the next input the idle time only grows, whichever clock the helper counts it on.
      const input = idle !== null && this.polledIdle !== null && idle < this.polledIdle;
      const lock = this.lockRead(reply.result.locked, sentAt, 'poll');
      if (lock !== null) this.presence(lock, lock, 'poll');
      if (input && this.sleepState.asleep) {
        this.ports.log('ATTENTION pause cleared reason=input');
        this.presence(this.sleepState.update({ system: false, display: false })!, 'input', 'poll');
      }
      this.polledIdle = idle;
    } finally {
      this.polling = false;
    }
  }

  /** blacklist.json's rules for `s`'s window part: a packaged app in front or under the pointer whose program file is not known is
   *  hidden too, since an exclusion may name that file. */
  private rulesFor(s: AttentionSample): BlacklistRules {
    const rules = this.ports.blacklist();
    const unknown = [s.front, s.mouse].flatMap((w) => (w?.bundleId?.includes('!') && w.exe == null ? [w.bundleId] : []));
    return unknown.length === 0 ? rules : { ...rules, bundles: new Set([...rules.bundles, ...unknown]) };
  }

  private tick(heartbeat = false): void {
    if (heartbeat) this.mediaDue = true;
    // Set before sampling: ending a pause from inside this beat must not start a second one.
    if (this.sending) return;
    this.sending = true;
    const mediaDue = this.mediaDue;
    this.mediaDue = false;
    void this.beat(mediaDue);
  }

  private async beat(mediaDue: boolean): Promise<void> {
    const generation = this.beatGeneration, revision = this.workspaceRevision, pauseMark = this.pauseMark, sentAt = this.ports.now();
    let posted = false;
    let edgesLeft = this.pendingEdges.length;
    let opened = false;
    try {
      const aware = this.ports.aware() && this.reading;
      const sampled = await this.sample(aware, mediaDue);
      // A pause the shell saw while the sample was out drops it: it may hold titles read before.
      if (sampled === null || generation !== this.beatGeneration || revision !== this.workspaceRevision || pauseMark !== this.pauseMark) return;
      const { sample: current, callMic, mainHeight, videoRect, full } = sampled;
      const edge = this.lockRead(current.locked, sentAt, 'beat');
      if (edge !== null) {
        this.pauseRendering(edge, edge, 'beat');
        this.queueEdge(edge, current.ts);
      }
      this.last = current;
      this.reflexValue = this.reflexes.update(current, mainHeight, videoRect);
      this.ports.onSample(current, full);
      const window = aware ? windowPart(current, this.rulesFor(current), this.ports.ownPids()) : null;
      const body = coarseBeat(current, callMic, this.pendingEdges[0] ?? null, window);
      posted = true;
      edgesLeft = this.pendingEdges.length;
      const { status, body: answer } = await this.ports.post(body);
      if (generation !== this.beatGeneration) return;
      const ok = status >= 200 && status < 300, known = this.answer !== null;
      const decoded = ok ? decodeAnswer(answer) : null;
      this.coarseFails = decoded ? 0 : this.coarseFails + 1;
      // agentd may still be paused: reading resumes only once it says it is not, to a beat sent after the shell saw a pause.
      const next = decoded ?? (this.answer && { ...NO_ANSWER, paused: this.answer.paused });
      this.setAnswer(next && { ...next, paused: next.paused || pauseMark !== this.pauseMark || this.coarseFails >= COARSE_FAILS_PAUSE });
      if (decoded && this.mediaSample) this.checkedAt = this.mediaSample.at;
      opened = !known && this.reading && this.ports.aware();
      if (ok) {
        if (edgesLeft > 0) this.pendingEdges.shift();
        edgesLeft = 0;
        this.loggedCoarse = null;
      } else {
        if (status !== this.loggedCoarse) this.ports.log(`ATTENTION coarse failed code=${status}${status === 0 ? ' (agentd unreachable)' : ''}`);
        this.loggedCoarse = status;
      }
    } finally {
      this.sending = false;
      const stale = !posted && revision !== this.workspaceRevision;
      // A failed read or POST keeps its edges for the next beat rather than retrying at once; only an edge that came meanwhile goes now.
      // agentd's first answer that allows reading has the window read at once.
      if (this.workspaceDirty && !opened && (posted || stale)) this.queueRefresh();
      if (opened || this.pendingEdges.length > (stale ? 0 : edgesLeft)) this.tick();
      else if (this.mediaDue && this.running && !this.paused) this.tick();
    }
  }

  /** Media probes have their own cadence; a burst of workspace or AX events only refreshes the window. */
  private async sample(aware: boolean, mediaDue: boolean): Promise<{ sample: AttentionSample; callMic: boolean | null;
    mainHeight: number | null; videoRect: Rect | null; full: boolean } | null> {
    const generation = this.beatGeneration, revision = this.workspaceRevision;
    const sensesInput = this.ports.sensesInput();
    const known = this.workspaceSample;
    // An app can come to the front before its window opens, and nothing tells when it does.
    const changed = this.workspaceDirty || known === null || (aware && !this.workspaceTitled);
    const full = changed || (known!.front !== null && !known!.front.window);
    if (full) this.workspaceDirty = false;
    const mediaNeeded = this.ports.media() && !this.paused;
    if (!mediaNeeded) this.mediaSample = null;
    const media = mediaNeeded && (mediaDue || this.mediaSample === null);
    const askedAt = this.ports.now();
    const reply = await sampleKnown(() => this.ports.helper.request('attention.sample', {
      include_titles: full && aware && this.reading, include_input: sensesInput, include_audio: media,
      signals_only: !full, include_media: media,
    }));
    if (!reply.ok) {
      if (full) this.workspaceDirty = true;
      if (reply.error.code !== this.loggedFailure) this.ports.log(`ATTENTION sample failed code=${reply.error.code}`);
      this.loggedFailure = reply.error.code;
      return null;
    }
    this.loggedFailure = null;
    if (generation !== this.beatGeneration) return null;
    const signals = reply.result;
    if (media && !this.paused && this.ports.media()) {
      const { audio_clients, camera_active, mic_active, video_pids, front_gpu_busy, capture_indicator } = signals;
      const front = full ? signals.front : this.workspaceSample?.front;
      const frontPid = revision === this.workspaceRevision ? front?.pid ?? null : null;
      this.mediaSample = { signals: { audio_clients, camera_active, mic_active, video_pids, front_gpu_busy, capture_indicator },
        frontPid, at: askedAt, ts: signals.ts, own: this.ports.ownCaptureRecent() };
      if (capture_indicator !== null && !this.mediaSample.own) this.indicatorRead = askedAt;
    }
    if (revision !== this.workspaceRevision) return null;
    if (full && this.running) {
      this.workspaceSample = signals;
      this.workspaceTitled = aware;
      const pid = signals.front?.pid;
      void this.ports.axWatch.set('attention', pid && this.reading ? {
        pid, notifications: WATCHED, onNotification: (data) => {
          if (WATCHED.includes(String(data.notification)) && !this.titleKnown(data)) this.refresh();
        },
      } : null);
    }
    if (aware && !this.reading) return null;
    const saved = this.workspaceSample;
    const raw = !full && saved ? { ...signals, front: saved.front, focus_role: saved.focus_role,
      focus_window_role: saved.focus_window_role, focus_window_subrole: saved.focus_window_subrole } : signals;
    const held = this.mediaSample;
    const age = held ? this.ports.now() - held.at : Infinity;
    const previous = age >= 0 && age < MEDIA_MAX_AGE_MS ? held : null;
    if (previous && !media) Object.assign(raw, previous.signals);
    if (previous?.frontPid !== raw.front?.pid) raw.front_gpu_busy = null;
    const front = raw.front;
    const bundleId = front?.app_id ?? null, windowId = front?.window?.window_id ?? null;
    const nowMs = this.ports.now();
    const tabKey = aware && browserAsks(bundleId)
      ? `${bundleId}:${front?.pid ?? ''}:${windowId ?? ''}:${front?.window?.title ?? front?.focused_window_title ?? ''}`
      : null;
    const freshTab = this.cachedTab !== null && this.cachedTab.key === tabKey && nowMs - this.cachedTab.at < 5000 ? this.cachedTab.reply : null;
    const needScreens = !!front?.window && this.cachedScreens === null;
    // Also a beat that reads no window asks for the tab when the answer it kept is too old: a page can change under the same title.
    const [tab, screens] = await Promise.all([
      tabKey === null || freshTab !== null ? Promise.resolve(freshTab)
        : this.ports.helper.request('browser.front_tab', { app_id: bundleId }).then((r) => {
          if (revision === this.workspaceRevision) this.cachedTab = { key: tabKey, at: nowMs, reply: r };
          if (!r.ok && r.error.code === 'automation_undetermined' && !this.askedAutomation.has(bundleId!)) {
            this.askedAutomation.add(bundleId!);
            // The prompt waits for the user's answer, so the beat does not.
            void this.ports.helper.request('permissions.request', { kind: 'browserAutomation' });
          }
          return r;
        }),
      needScreens ? this.ports.helper.request('screens.list') : Promise.resolve(null),
    ]);
    if (screens?.ok && revision === this.workspaceRevision) this.cachedScreens = screens.result.screens;
    const frames = front?.window ? (this.cachedScreens ?? []) : [];
    const mainHeight = frames.find((s) => s.primary)?.frame.height ?? null;
    // The Settings switch `sense_input_counts`: off leaves `input` out and does not record it;
    // the helper's counters keep counting, so turning it back on starts from a fresh baseline.
    if (!sensesInput) this.inputActivity = new InputActivity();
    const input = sensesInput && raw.input_counters !== null && raw.input_idles !== null
      ? this.inputActivity.record(raw.ts, raw.input_counters, bundleId, raw.input_idles) : null;
    const sample = composeSample(raw, {
      browser: browserState({ appId: bundleId, exe: front?.exe }, tab, windowId), displays: frames.map((s) => s.frame), asleep: this.sleepState.asleep,
      userSpeaking: this.ports.userSpeaking(), input,
      screenCaptured: this.capture.update(previous && !media ? previous.ts : raw.ts, raw.capture_indicator, raw.mic_active, raw.camera_active,
        previous?.own ?? this.ports.ownCaptureRecent()),
      screenModeDecides: traits().screenModeDecidesFullscreen,
    });
    const callMic = this.callMic.update(raw.ts, raw.mic_active, raw.audio_clients, this.ports.ownPids());
    const scrolls = raw.input_counters?.scrolls ?? null;
    if (sample.frontVideo !== true || this.paused || this.ports.hidden()) {
      this.videoActive = false;
      this.videoRect = null;
      this.videoScrolls = null;
    } else if (front && (full || !this.videoActive || (scrolls !== null && scrolls !== this.videoScrolls))) {
      this.videoActive = true;
      this.videoScrolls = scrolls;
      const video = await this.ports.helper.request('ax.video_rect', { pid: front.pid });
      this.videoRect = video.ok ? video.result.rect : null;
    }
    // An app that still has no window is no news.
    return { sample, callMic, mainHeight, videoRect: this.videoRect, full: changed || (full && !!front?.window) };
  }
}
