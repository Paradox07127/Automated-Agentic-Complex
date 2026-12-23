// Window and focus events refresh the desktop snapshot. A separate presence beat carries counters and media signals.
import {
  AttentionBeats, attentionPayload, type AttentionSample, AttentionSleepState, type BlacklistRules, browserAsks,
  browserState, CallMic, CaptureTracker, coarseBeat, type CoarseContext, composeSample, decodeAttention, decodeRect, focusLine, frontAudioOut,
  gateLine, helperEdge, hides, InputActivity, type HelperY, type PresenceEdge, PresenceEdges, type RawAttention, type Rect, Reflex,
  type ReflexState, sampleKnown,
} from '../../common/attention.ts';
import { decodeApps } from '../../common/computer-control.ts';
import type { HelperAnswer, HelperPort } from '../../common/push-to-talk.ts';
import { screenModeDecidesFullscreen } from '../platform/index.ts';
import type { AxWatchMux } from './ax-watch.ts';
import type { WorkspaceWatch } from '../helper/workspace.ts';

const SIGNALS_MS = 2000;
const WINDOW_EVENT_DEBOUNCE_MS = 120;
const MEDIA_MAX_AGE_MS = 2 * SIGNALS_MS;
/** Failed coarse answers in a row after which reading stops until agentd answers again. */
const COARSE_FAILS_PAUSE = 3;
/** A read of the helper sent sooner than this after a presence edge may predate it, so it does not overrule it. */
const SETTLE_MS = 2000;
/** A packaged app's id is its AUMID (`PackageFamilyName!AppId`), which names no program file. */
const packaged = (appId: string | null): boolean => appId !== null && appId.includes('!');
type MediaSignals = Pick<RawAttention, 'audioClients' | 'cameraActive' | 'micActive' | 'videoPids' | 'frontGpuBusy' | 'captureIndicator'>;

/** C6 `POST /user/coarse`'s answer: agentd's judgment of the user and her stage after the beat. */
export interface UserAnswer {
  presence: string;
  stage: string;
  /** user_now's `doing`: sharing, meeting, gaming, watching, typing, reading, browsing or idle. */
  doing: string;
  absence: { id: string; since: number } | null;
  revision: number;
  typing: boolean;
  /** agentd's screen intake is off: the user paused observation, or she is hidden. */
  paused: boolean;
}

/** What every consumer reads while there is no answer (agentd not up, or the last POST failed, which keeps `paused`). */
export const NO_ANSWER: UserAnswer = Object.freeze({ presence: 'present', stage: 'normal', doing: 'idle', absence: null, revision: 0, typing: false,
  paused: false });

/** The answer, or null when a field is missing or of another type. */
function decodeAnswer(v: unknown): UserAnswer | null {
  const obj = (x: unknown) => (typeof x === 'object' && x !== null ? x as Record<string, unknown> : null);
  const o = obj(v), a = obj(o?.absence);
  if (!o || typeof o.presence !== 'string' || typeof o.stage !== 'string' || typeof o.doing !== 'string' || typeof o.revision !== 'number'
    || typeof o.typing !== 'boolean' || typeof o.paused !== 'boolean') return null;
  if (o.absence === null) return { presence: o.presence, stage: o.stage, doing: o.doing, absence: null, revision: o.revision, typing: o.typing,
    paused: o.paused };
  if (!a || typeof a.id !== 'string' || typeof a.since !== 'number') return null;
  return { presence: o.presence, stage: o.stage, doing: o.doing, absence: { id: a.id, since: a.since }, revision: o.revision,
    typing: o.typing, paused: o.paused };
}

export interface AttentionPorts {
  helper: HelperPort;
  /** `POST /context/attention`; the HTTP status, 0 when agentd could not be reached. */
  post(body: Record<string, unknown>): Promise<number>;
  workspace: WorkspaceWatch;
  axWatch: AxWatchMux;
  /** Read at each beat: whether the media probes (`include_media`, `include_audio`) run. */
  media(): boolean;
  /** `POST /user/coarse`; the HTTP status (0 when agentd could not be reached) and the JSON body. */
  postCoarse(body: Record<string, unknown>): Promise<{ status: number; body: unknown }>;
  /** Read at each beat: screen awareness is on, so the sample reads titles, the browser tab and the audio apps, and goes to `post`. */
  aware(): boolean;
  /** `<agentd_state_dir>/blacklist.json`'s rules now. */
  blacklist(): BlacklistRules;
  /** Read at each beat: `sense_input_counts`, `redact_sensitive`. */
  sensing(): { input: boolean; redact: boolean };
  /** This shell's processes (main and helper), never reported. */
  ownPids(): readonly number[];
  /** Whether the push-to-talk key is held; null without push-to-talk. */
  userSpeaking?(): boolean | null;
  /** Clicks near her in the last 10 s; null leaves `near_clicks_10s` out. */
  nearClicks?(): number | null;
  /** Our own screen capture lights the capture indicator. */
  ownCaptureRecent?(): boolean;
  /** Unix milliseconds. */
  now(): number;
  /** Runs `fn` every `ms` until the returned function is called. */
  every(ms: number, fn: () => void): () => void;
  /** Runs `fn` once after `ms` unless the returned function is called first. */
  after(ms: number, fn: () => void): () => void;
  log(line: string): void;
  /** After each beat's sample. */
  onSample?(sample: AttentionSample, freshWorkspace: boolean): void;
  /** True when the screen locks or the display or system sleeps, false once unlocked and awake. */
  onSystemPaused?(paused: boolean): void;
  /** The reflex rect's C3 y (`helperYFor`). */
  helperY: HelperY;
}

export class AttentionSampler {
  private readonly ports: AttentionPorts;
  private readonly beats: AttentionBeats;
  private readonly edges = new PresenceEdges();
  private readonly sleepState = new AttentionSleepState();
  private inputActivity = new InputActivity();
  /** `now()` of the first beat with `sense_input_counts` on since a beat saw it off; null while off. */
  private inputOnAt: number | null = -Infinity;
  private readonly capture = new CaptureTracker();
  private readonly callMic = new CallMic();
  /** Browsers whose Automation grant this run asked for. */
  private readonly askedAutomation = new Set<string>();
  private readonly reflexes: Reflex;
  private pendingEdges: PresenceEdge[] = [];
  /** Kept until a coarse POST that carried the first one succeeded. */
  private coarseEdges: PresenceEdge[] = [];
  // Edges from either source apply at once; a settled read of the helper's lock overrules the recorded lock, and sleep
  // ends on a wake from either source, a helper hello or input the helper saw.
  private locked = false;
  private paused = false;
  /** `now()` of the last presence edge. */
  private edgeAt = -Infinity;
  /** The last settled poll's `idle_s` since the last presence edge. */
  private polledIdle: number | null = null;
  /** The lock poll while paused with the beats stopped. */
  private stopPoll: (() => void) | null = null;
  private sending = false;
  private polling = false;
  private last: AttentionSample | null = null;
  private answer: UserAnswer | null = null;
  private reflexValue: ReflexState | null = null;
  private loggedGate: string | null = null;
  private loggedFocus: string | null = null;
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
  private mediaSample: { signals: MediaSignals; frontPid: number | null; at: number; ts: number } | null = null;
  private mediaDue = false;
  private workspaceTimer: (() => void) | null = null;
  private videoRect: Rect | null = null;
  private videoActive = false;
  private cachedScreens: Record<string, unknown>[] | null = null;
  private cachedTab: { key: string; at: number; reply: HelperAnswer<'browser.front_tab'> } | null = null;
  /** `apps.running`'s program file name of the packaged front app `appId` in process `pid`; `exe` null when it gave none. */
  private frontExe: { pid: number; appId: string; exe: string | null } | null = null;

  constructor(ports: AttentionPorts) {
    this.ports = ports;
    this.reflexes = new Reflex(ports.helperY);
    this.beats = new AttentionBeats(() => this.tick(true), () => { void this.pollLock(); }, ports.every, SIGNALS_MS);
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

  /** agentd's last answer says its screen intake is on: only then are titles read, the AX watch installed and the
   *  recorders run. */
  get reading(): boolean {
    return this.answer !== null && !this.answer.paused;
  }

  /** The shell saw agentd's screen intake pause (she is hidden, or observation is paused): reading stops now, not at the
   *  next answer. */
  pauseIntake(): void {
    // Bumped before any answer too: the first answer may come to a beat sent before the pause.
    this.pauseMark += 1;
    if (!this.reading) return;
    this.answer = { ...this.answer!, paused: true };
    this.ports.axWatch.pause(true);
    void this.ports.axWatch.set('attention', null);
  }

  /** The front window's pid and id read once now, without titles, for an ask of the user's own while not `reading`; the
   *  beats, the last sample and the AX watch stay as they are. null when the helper gives none. */
  async frontNow(): Promise<{ pid: number; windowId: number | null } | null> {
    const reply = await this.ports.helper.request('attention.sample', {
      signals_only: false, include_titles: false, include_input: false, include_audio: false, include_media: false,
    });
    const front = reply.ok ? decodeAttention(reply.result).front : null;
    return front && { pid: front.pid, windowId: front.window?.windowId ?? null };
  }

  /** The front window covers a whole display. */
  get frontFullscreen(): boolean {
    return this.last?.fullscreen === true;
  }

  /** The front app's video or game rect in C3 global points, set at each beat. */
  get reflex(): ReflexState | null {
    return this.reflexValue;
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
    this.frontExe = null;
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
    if (running) {
      if (this.beats.running) return;
      this.stopPoll?.();
      this.stopPoll = null;
      this.beats.start();
      this.refresh();
    } else {
      this.beatGeneration += 1;
      this.beats.stop();
      this.workspaceTimer?.();
      this.workspaceTimer = null;
      this.workspaceDirty = true;
      this.workspaceSample = null;
      this.mediaSample = null;
      this.mediaDue = false;
      this.ports.axWatch.pause(true);
      void this.ports.axWatch.set('attention', null);
      this.pendingEdges = [];
      this.coarseEdges = [];
      this.answer = null;
      this.syncPoll();
    }
  }

  /** Host `powerMonitor` lock/unlock signal alongside helper `presence.watch`. */
  setSystemLock(locked: boolean): void {
    this.presence(locked ? 'lock' : 'unlock', locked ? 'lock' : 'unlock', 'power');
  }

  /** Host `powerMonitor` suspend/resume signal alongside helper `presence.watch`. */
  setSystemSleep(asleep: boolean): void {
    const edge = this.sleepState.update({ system: asleep, display: asleep });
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
    const change = helperEdge(data.edge);
    if (change === null) return;
    if ('lock' in change) {
      this.presence(change.lock ? 'lock' : 'unlock', String(data.edge), 'helper');
      return;
    }
    const edge = this.sleepState.update(change);
    if (edge !== null) this.presence(edge, String(data.edge), 'helper');
  }

  /** Coalesce related native notifications and requests for a fresh window snapshot. */
  refresh(): void {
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
    if (browserAsks(front.appId)) return false;
    // An empty AX title is no title: the sample then shows the window's own, which can change under it.
    return typeof window?.title === 'string' && window.title !== '' && window.title === front.focusedWindowTitle;
  }

  private queueRefresh(): void {
    if (!this.beats.running || this.paused || this.workspaceTimer !== null) return;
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
    const observed = this.beats.running ? this.edges.observe(edge, this.ports.now() / 1000) : null;
    if (observed !== null) {
      this.pendingEdges.push(observed);
      this.coarseEdges.push(observed);
    }
    this.pauseRendering(edge, cause, by);
    if (observed !== null) {
      this.workspaceDirty = true;
      this.tick();
    }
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
    this.ports.onSystemPaused?.(paused);
    this.beats.setPaused(paused);
    this.syncPoll();
  }

  /** The lock poll runs while paused: in the beats while agentd runs, else on its own. */
  private syncPoll(): void {
    if (this.paused && !this.beats.running) {
      this.stopPoll ??= this.ports.every(AttentionBeats.PAUSED_INTERVAL_MS, () => { void this.pollLock(); });
    } else {
      this.stopPoll?.();
      this.stopPoll = null;
    }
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

  /** blacklist.json's rules for `s`'s payload: a packaged front app is hidden too when an exclusion names its program file,
   *  as computer use holds it, or when that file is not known. */
  private rulesFor(s: AttentionSample): BlacklistRules {
    // An incognito window is hidden whatever blacklist.json says, as capturer.ts refuses it.
    const rules = { ...this.ports.blacklist(), incognito: true }, front = s.front;
    if (!front || !packaged(front.bundleId)) return rules;
    const exe = this.frontExe?.pid === front.pid && this.frontExe.appId === front.bundleId ? this.frontExe.exe : null;
    const byExe = exe === null || hides({ ...rules, mode: 'deny' }, { ...front, bundleId: exe.toLowerCase() }, this.ports.ownPids());
    return byExe ? { ...rules, bundles: new Set([...rules.bundles, front.bundleId!]) } : rules;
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
    let coarseSent = false;
    let opened = false;
    try {
      const aware = this.ports.aware() && this.reading;
      const sampled = await this.sample(aware, mediaDue);
      // A pause the shell saw while the sample was out drops it: it may hold titles read before.
      if (sampled === null || generation !== this.beatGeneration || revision !== this.workspaceRevision || pauseMark !== this.pauseMark) return;
      const { sample: current, raw, coarse, mainHeight, videoRect, full } = sampled;
      const edge = this.lockRead(current.locked, sentAt, 'beat');
      if (edge !== null) {
        this.pauseRendering(edge, edge, 'beat');
        const observed = this.edges.observe(edge, current.ts);
        if (observed !== null) {
          this.pendingEdges.push(observed);
          this.coarseEdges.push(observed);
        }
      }
      current.edge = this.pendingEdges.shift() ?? null;
      coarse.edge = this.coarseEdges[0] ?? null;
      this.last = current;
      this.reflexValue = this.reflexes.update(current, mainHeight, videoRect);
      this.ports.onSample?.(current, full);
      if (aware) {
        const gate = gateLine(current);
        if (gate !== this.loggedGate) {
          this.loggedGate = gate;
          this.ports.log(gate);
        }
        const focus = focusLine(current);
        if (focus !== this.loggedFocus) {
          this.loggedFocus = focus;
          this.ports.log(focus);
        }
      }
      const coarseBody = coarseBeat(raw, coarse, sampled.sensing);
      const body = aware ? attentionPayload(current, this.rulesFor(current), this.ports.ownPids(), sampled.sensing.redact) : null;
      posted = true;
      const [{ status, body: answer }] = await Promise.all([this.ports.postCoarse(coarseBody), body && this.ports.post(body)]);
      if (generation !== this.beatGeneration) return;
      const ok = status >= 200 && status < 300, wasReading = this.reading, known = this.answer !== null;
      const decoded = ok ? decodeAnswer(answer) : null;
      this.coarseFails = decoded ? 0 : this.coarseFails + 1;
      // agentd may still be paused: reading resumes only once it says it is not, to a beat sent after the shell saw a pause.
      this.answer = decoded ?? (this.answer && { ...NO_ANSWER, paused: this.answer.paused });
      if (this.answer && (pauseMark !== this.pauseMark || this.coarseFails >= COARSE_FAILS_PAUSE)) this.answer = { ...this.answer, paused: true };
      opened = !known && this.reading && this.ports.aware();
      if (this.reading !== wasReading) this.ports.axWatch.pause(!this.reading);
      if (!this.reading && wasReading) void this.ports.axWatch.set('attention', null);
      else if (this.reading && !wasReading) this.workspaceDirty = true;
      if (ok) {
        if (coarse.edge !== null) this.coarseEdges.shift();
        coarseSent = true;
        this.loggedCoarse = null;
      } else {
        if (status !== this.loggedCoarse) this.ports.log(`ATTENTION coarse failed code=${status}${status === 0 ? ' (agentd unreachable)' : ''}`);
        this.loggedCoarse = status;
      }
    } finally {
      this.sending = false;
      // A failed coarse POST keeps its edge for the next beat rather than retrying at once.
      // agentd's first answer that allows reading has the window read at once.
      if (this.workspaceDirty && !opened && (posted || revision !== this.workspaceRevision)) this.queueRefresh();
      if (posted && (opened || this.pendingEdges.length > 0 || (coarseSent && this.coarseEdges.length > 0))) this.tick();
      else if (this.mediaDue && this.beats.running && !this.paused) this.tick();
    }
  }

  /** Media probes have their own cadence; a burst of workspace or AX events only refreshes the window. */
  private async sample(aware: boolean, mediaDue: boolean): Promise<{ sample: AttentionSample; raw: RawAttention; coarse: CoarseContext;
    sensing: { input: boolean; redact: boolean }; mainHeight: number | null; videoRect: Rect | null; full: boolean } | null> {
    const generation = this.beatGeneration, revision = this.workspaceRevision;
    const sensing = this.ports.sensing();
    const full = this.workspaceDirty || this.workspaceSample === null || (aware && !this.workspaceTitled);
    if (full) this.workspaceDirty = false;
    const mediaNeeded = this.ports.media() && !this.paused;
    if (!mediaNeeded) this.mediaSample = null;
    const media = mediaNeeded && (mediaDue || this.mediaSample === null);
    const reply = await sampleKnown(() => this.ports.helper.request('attention.sample', {
      include_titles: full && aware, include_input: sensing.input, include_audio: media,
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
    const signals = decodeAttention(reply.result);
    if (media && !this.paused && this.ports.media()) {
      const { audioClients, cameraActive, micActive, videoPids, frontGpuBusy, captureIndicator } = signals;
      const front = full ? signals.front : this.workspaceSample?.front;
      const frontPid = revision === this.workspaceRevision ? front?.pid ?? null : null;
      this.mediaSample = { signals: { audioClients, cameraActive, micActive, videoPids, frontGpuBusy, captureIndicator },
        frontPid, at: this.ports.now(), ts: signals.ts };
    }
    if (revision !== this.workspaceRevision) return null;
    if (full && this.beats.running) {
      this.workspaceSample = signals;
      this.workspaceTitled = aware;
      const pid = signals.front?.pid;
      void this.ports.axWatch.set('attention', pid && this.reading ? {
        pid, notifications: ['focus', 'window', 'title', 'geometry'], onNotification: (data) => {
          if (['focus', 'window', 'title', 'geometry'].includes(String(data.notification)) && !this.titleKnown(data)) this.refresh();
        },
      } : null);
    }
    const saved = this.workspaceSample;
    const raw = !full && saved ? { ...signals, front: saved.front, focusRole: saved.focusRole,
      focusWindowRole: saved.focusWindowRole, focusWindowSubrole: saved.focusWindowSubrole } : signals;
    const held = this.mediaSample;
    const age = held ? this.ports.now() - held.at : Infinity;
    const previous = age >= 0 && age < MEDIA_MAX_AGE_MS ? held : null;
    if (previous && !media) Object.assign(raw, previous.signals);
    if (previous?.frontPid !== raw.front?.pid) raw.frontGpuBusy = null;
    const front = raw.front;
    const bundleId = front?.appId ?? null;
    const nowMs = this.ports.now();
    const tabKey = aware && browserAsks(bundleId)
      ? `${bundleId}:${front?.pid ?? ''}:${front?.window?.windowId ?? ''}:${front?.window?.title ?? front?.focusedWindowTitle ?? ''}`
      : null;
    const cachedTab = tabKey !== null && this.cachedTab?.key === tabKey ? this.cachedTab : null;
    const freshTab = cachedTab !== null && nowMs - cachedTab.at < 5000 ? cachedTab.reply : null;
    const needScreens = !!front?.window && this.cachedScreens === null;
    const needExe = aware && front !== null && packaged(bundleId) && !(this.frontExe?.pid === front.pid && this.frontExe.appId === bundleId);
    // A beat that reads no window asks for the tab only when the answer it kept is too old: a page can change under the same title.
    const [tab, screens, apps] = await Promise.all([
      tabKey === null ? Promise.resolve(null) : freshTab !== null || (!full && cachedTab === null) ? Promise.resolve(freshTab)
        : this.ports.helper.request('browser.front_tab', { app_id: bundleId }).then((r) => {
          if (r.ok && r.result.incognito !== true && revision === this.workspaceRevision) this.cachedTab = { key: tabKey, at: nowMs, reply: r };
          else if (this.cachedTab?.key === tabKey) this.cachedTab = null;
          if (!r.ok && r.error.code === 'automation_undetermined' && !this.askedAutomation.has(bundleId!)) {
            this.askedAutomation.add(bundleId!);
            // The prompt waits for the user's answer, so the beat does not.
            void this.ports.helper.request('permissions.request', { kind: 'browserAutomation' });
          }
          return r;
        }),
      needScreens ? this.ports.helper.request('screens.list') : Promise.resolve(null),
      needExe ? this.ports.helper.request('apps.running', { pid: front!.pid }) : Promise.resolve(null),
    ]);
    if (screens?.ok) this.cachedScreens = screens.result.screens;
    if (apps?.ok) this.frontExe = { pid: front!.pid, appId: bundleId!, exe: decodeApps(apps.result).find((a) => a.pid === front!.pid)?.exe ?? null };
    const frames = front?.window ? (this.cachedScreens ?? []) : [];
    const displays = frames.map((s) => decodeRect(s?.frame)).filter((r): r is Rect => r !== null);
    const main = frames.find((s) => s?.primary === true);
    const mainHeight = decodeRect(main?.frame)?.height ?? null;
    const ownPids = this.ports.ownPids();
    const frontOut = raw.audioClients && frontAudioOut(raw.audioClients, front?.pid ?? null);
    // The Settings switch `sense_input_counts`: off leaves `input` out and does not record it;
    // the helper's counters keep counting, so turning it back on starts from a fresh baseline.
    if (!sensing.input) this.inputActivity = new InputActivity();
    this.inputOnAt = !sensing.input ? null : this.inputOnAt ?? nowMs;
    const input = sensing.input && raw.inputCounters !== null && raw.inputIdles !== null
      ? this.inputActivity.record(raw.ts, raw.inputCounters, bundleId, raw.inputIdles) : null;
    // The watcher's near clicks keep counting while the switch is off: left out until its 10 s window holds none of those.
    if (input !== null) input.nearClicks10s = nowMs - this.inputOnAt! >= 10_000 ? this.ports.nearClicks?.() ?? null : null;
    const sensed = { input, frontAudioOut: frontOut };
    const screenCaptured = this.capture.update(previous && !media ? previous.ts : raw.ts, raw.captureIndicator, raw.micActive, raw.cameraActive,
      this.ports.ownCaptureRecent?.() ?? false);
    const userSpeaking = this.ports.userSpeaking?.() ?? null;
    const asleep = this.sleepState.asleep;
    const screenModeDecides = screenModeDecidesFullscreen();
    const sample = composeSample(raw, {
      browser: browserState(bundleId, tab, front?.window?.windowId ?? null), displays, asleep, userSpeaking, sensed, screenCaptured, screenModeDecides,
    });
    const callMic = this.callMic.update(raw.ts, raw.micActive, raw.audioClients, ownPids);
    const coarse: CoarseContext = { displays, asleep, edge: null, userSpeaking, screenCaptured, callMic, input: sensed.input, screenModeDecides };
    if (sample.frontVideo !== true) {
      this.videoActive = false;
      this.videoRect = null;
    } else if (front && (full || !this.videoActive)) {
      this.videoActive = true;
      const video = await this.ports.helper.request('ax.video_rect', { pid: front.pid });
      this.videoRect = video.ok ? decodeRect(video.result.rect) : null;
    }
    return { sample, raw, coarse, sensing, mainHeight, videoRect: this.videoRect, full };
  }
}
