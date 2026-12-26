// Screen awareness reads the front window on its own; feed requests are answered with a window's text, OCR text or picture. Logs hold no content.
import { createHash } from 'node:crypto';
import {
  type AttentionSample, type BlacklistRules, browserAsks, browserState, mayBePrivate, type RawWindow, type Rect,
  sampleKnown,
} from '../../common/attention.ts';
import { type CaptureWindow, captureBlockReason, readGate } from '../../common/capture-rules.ts';
import { i18n } from '../../common/i18n.ts';
import type { HelperAnswer, HelperPort } from '../../common/push-to-talk.ts';
import {
  type AgentdReply, allowsRequest, type CaptureFailure, captureFailure, captureTargetChange, CaptureTriggers,
  type ContextPolicy, type ContextResult, contextImageBody, contextTextBody, decideSelection, decodeWindows, type FeedRequest as RequestData, feedRequest,
  frontWindow, imageResult, lookRefusal, type LookResult, lookResult, type LookTarget, OwnCapture, resultText, userAsked,
  scalarCount, selectionBlockReason, type SelectionDecision, textResult, windowNow,
} from '../../common/screen-context.ts';
import type { AxWatchMux } from '../attention/ax-watch.ts';
import type { UserAnswer } from '../attention/sampler.ts';

export interface ContextPorts {
  helper: HelperPort;
  axWatch: AxWatchMux;
  /** A POST to agentd; status 0 when agentd could not be reached. */
  post(path: string, body: Record<string, unknown>): Promise<AgentdReply>;
  blacklist(): BlacklistRules;
  /** Read at each tick, request and send: config.json's screen context settings (`contextPolicy`). */
  policy(): ContextPolicy;
  /** AttentionSampler.user: whether the user is away, when an absence ends and whether agentd's screen intake is paused,
   *  for the automatic reads. */
  user(): UserAnswer;
  refreshAttention(): void;
  ownPids(): readonly number[];
  /** Unix milliseconds. */
  now(): number;
  after(ms: number, fn: () => void): () => void;
  log(line: string): void;
  /** Screen awareness is on: while agentd runs the capturer reads automatically, else only on request. */
  aware(): boolean;
  /** The 屏幕识读 plug-in is on: only then does 屏幕识读 read or name a window. */
  reading(): boolean;
  /** The user's line to agentd's `POST /say`; status 0 when agentd could not be reached. */
  say(body: Record<string, unknown>): Promise<AgentdReply>;
  /** Each 屏幕识读 she was asked, and each refused one no page tells of. */
  onLook?(result: LookResult): void;
}

/** A window behind ours smaller than this on a side is no window the user looks at. */
const LOOK_MIN_SIDE = 80;
/** How long a read waits for the attention beat that says which window is in front after it. */
const SAMPLE_WAIT_MS = 2500;
const NOTIFICATIONS = ['value', 'title', 'focus'];
const WATCH_ID = 'context';
const RECENT_SIGNATURES = 64;
/** How long OCR stays off after the helper answered `ocr_unavailable`, unless a new helper says hello. */
const OCR_OFF_MS = 600_000;
/** A refused `context` watch is asked again on the same app after this. */
const WATCH_RETRY_MS = 5_000;

/** A request survives settings changes while queued, but never a stop or a pause of its source. */
type FeedRequest = RequestData & {
  current(): boolean;
  /** agentd stopped since, so nothing waits for the answer. */
  stopped(): boolean;
};

const digest = (signature: string) => createHash('sha256').update(signature).digest('hex');

/** The side of textAreaRatio's grid cells, in the helper's screen units (points on macOS, physical pixels on Windows):
 *  about one line of text. */
const TEXT_AREA_CELL = 16;

/** The share (0–1) of `window` covered by `rects`, counted over a grid of cells whose centre a rect holds. */
function textAreaRatio(rects: readonly Rect[], window: Rect): number {
  const cols = Math.ceil(window.width / TEXT_AREA_CELL), rows = Math.ceil(window.height / TEXT_AREA_CELL);
  const covered = new Uint8Array(cols * rows);
  // The first cell whose centre is at or after `at`, `at` measured from the window's edge.
  const cell = (at: number, count: number) => Math.min(count, Math.max(0, Math.ceil(at / TEXT_AREA_CELL - 0.5)));
  for (const { x, y, width, height } of rects) {
    const c0 = cell(x - window.x, cols), c1 = cell(x + width - window.x, cols);
    const r0 = cell(y - window.y, rows), r1 = cell(y + height - window.y, rows);
    for (let r = r0; r < r1; r++) covered.fill(1, r * cols + c0, r * cols + Math.max(c0, c1));
  }
  return covered.reduce((sum, v) => sum + v, 0) / covered.length;
}

/** `/context/text`'s fields for a whole-window read's text rects in `window`, or none. */
function textArea(rects: readonly Rect[] | undefined, window: Rect | null): Record<string, number> {
  if (!rects || window === null || window.width <= 0 || window.height <= 0) return {};
  return { text_area_ratio: textAreaRatio(rects, window), window_area: window.width * window.height };
}

export class ContextCapturer {
  private readonly ports: ContextPorts;
  private policy: ContextPolicy;
  /** Bumped by each stop, start and consent change: what was read under an older one is dropped even if consent came back. */
  private generation = 0;
  private manual = 0;
  private background = 0;
  private stops = 0;
  private readonly own = new OwnCapture();
  private triggers = new CaptureTriggers();
  /** The last accepted signature per window, for automatic reads. */
  private lastSent = new Map<number, string>();
  private mode: 'off' | 'manual' | 'automatic' = 'off';
  private pendingRequests = 0;
  private cancelRead: (() => void) | null = null;
  private watchAvailable = false;
  private observesValue = false;
  private sampleKey: string | null = null;
  private sample: AttentionSample | null = null;
  private suspended = false;
  private readonly waiters = new Set<(s: AttentionSample | null) => void>();
  /** An automatic read is under way. */
  private reading = false;
  private readAgain = false;
  private requests: Promise<void> = Promise.resolve();
  private sending: Promise<void> = Promise.resolve();
  /** The pid the `context` watch is on; undefined after a helper change, so the next observe() always sets the subscription. */
  private observedPid: number | null | undefined = null;
  /** The pid and code of the `context` watch's last logged refusal. */
  private refusalLogged = '';
  private cancelRetry: (() => void) | null = null;
  private ocrOffUntil = -Infinity;

  constructor(ports: ContextPorts) {
    this.ports = ports;
    this.policy = ports.policy();
  }

  update(sample: AttentionSample, freshWorkspace = true): void {
    if ((sample.locked || sample.asleep) && !this.screenOff()) this.endReads();
    this.sample = sample;
    if (freshWorkspace) for (const w of this.waiters) w(sample);
    // A manual look needs a fresh sample and must notice a permission revoked and restored
    // mid-read. When idle it needs neither a settings read nor a front-window watch.
    if (this.mode === 'off' || (this.mode === 'manual' && !this.pendingRequests)) return;
    this.refreshPolicy();
    if (this.mode !== 'automatic') return;
    if (sample.input && sample.input.idles.key < 2) {
      this.triggers.keyPressed();
      // The gap starts over, so a read armed for the longer gap moves to the new deadline.
      if (this.cancelRead !== null) {
        this.cancelRead();
        this.cancelRead = null;
        this.scheduleRead();
      }
    }
    const key = JSON.stringify([sample.front?.pid, sample.front?.windowId, sample.front?.title, sample.focusRole,
      sample.frontIncognito, sample.secureInput, sample.locked, sample.asleep, this.ports.user().absence, this.ports.user().paused]);
    if (key !== this.sampleKey) {
      this.sampleKey = key;
      this.tick();
    } else if (!this.observesValue && sample.input && sample.input.idles.key < 2) {
      this.textChanged();
    }
  }

  /** agentd is up. A restarted agentd has forgotten every window's text, so the dedup and trigger
   *  state start over. */
  start(mode: 'manual' | 'automatic'): void {
    if (this.mode === mode) return;
    if (this.mode !== 'off') this.stop();
    this.generation += 1;
    this.triggers = new CaptureTriggers();
    this.lastSent = new Map();
    this.mode = mode;
    this.sampleKey = null;
    if (mode === 'automatic') this.ports.refreshAttention();
  }

  /** On while agentd runs: automatic while `aware`, else manual. */
  agentd(running: boolean): void {
    if (running) this.start(this.ports.aware() ? 'automatic' : 'manual');
    else this.stop();
  }

  /** AttentionSampler's `onIntake`: after a pause the same window's text is read and sent afresh. */
  intake(on: boolean): void {
    if (on) return;
    this.background++;
    this.triggers = new CaptureTriggers();
    this.lastSent = new Map();
  }

  private endReads(): void {
    this.generation++;
    this.manual++;
    this.background++;
    // The next session can read while an old helper reply is still on its way.
    this.requests = Promise.resolve();
    this.cancelRead?.();
    this.cancelRead = null;
    this.readAgain = false;
    for (const notify of this.waiters) notify(null);
  }

  /** A system lock or sleep arrives before the next beat, even while the previous one is pending. */
  systemPaused(paused: boolean): void {
    this.suspended = paused;
    this.sampleKey = null;
    if (paused) {
      this.endReads();
      if (this.observedPid != null) void this.observe(null);
    }
  }

  /** Reads in flight are dropped and the watch stops. */
  stop(): void {
    this.mode = 'off';
    this.stops++;
    this.endReads();
    void this.observe(null);
  }

  /** The helper said hello (true) or went (false); a new helper has no watches. */
  helper(running: boolean): void {
    if (!running) this.endReads();
    this.observedPid = undefined;
    this.refusalLogged = '';
    this.cancelRetry?.();
    this.watchAvailable = this.observesValue = false;
    this.sampleKey = null;
    this.ocrOffUntil = -Infinity;
  }

  private textChanged(): void {
    this.triggers.axNotified(this.seconds());
    this.scheduleRead();
  }

  private scheduleRead(): void {
    if (this.mode !== 'automatic' || this.cancelRead !== null) return;
    const due = this.triggers.notificationDue();
    if (due === null) return;
    this.cancelRead = this.ports.after(Math.max(1, Math.ceil((due - this.seconds()) * 1000)), () => {
      this.cancelRead = null;
      this.tick();
    });
  }

  /** Every `/feed` event; `request`s are handled one after another, only between `start()` and `stop()`. */
  feed(e: { event: string; data: string }): void {
    if (this.mode === 'off') return;
    const data = feedRequest(e);
    if (!data) return;
    const source = userAsked(data.reason) ? 'manual' : 'background';
    if (source === 'background' && this.mode !== 'automatic') return;
    const run = this[source], { generation, stops } = this;
    const request = { ...data, current: () => run === this[source], stopped: () => stops !== this.stops };
    if (this.blocked(request)) return;
    this.pendingRequests++;
    // Judged at its turn: the settings can change while it waits.
    this.requests = this.requests.then(async () => {
      if (request.current()) await this.handle(request);
      else this.dropped(request, generation);
    });
    void this.requests.then(() => this.sending).finally(() => { this.pendingRequests--; });
  }

  /** For the attention sampler's `ownCaptureRecent`: a screenshot or OCR of ours is running or just ended. */
  ownCaptureRecent(): boolean {
    return this.own.recent(this.ports.now());
  }

  /** 屏幕识读: asks her about the window in front, or, with a window of ours in front, the nearest one behind it. `page`: the
   *  page that asked shows a refusal itself. */
  async look(page = false): Promise<LookResult> {
    const result = await this.askLook();
    this.ports.log(`LOOK result=${resultText(result)}`);
    if (result.kind === 'asked' || !page) this.ports.onLook?.(result);
    return result;
  }

  private async askLook(): Promise<LookResult> {
    const current = this.manualRead();
    const target = await this.lookTarget();
    if ('why' in target) return { kind: 'refused', why: target.why };
    if (!current()) return { kind: 'refused', why: 'paused' };
    return lookResult(await this.ports.say({ text: i18n.t('appCommon:look.ask'), source: 'text', look: true, look_window: target.window }), target.title);
  }

  private manualRead(): () => boolean {
    const generation = this.generation, manual = this.manual;
    return () => generation === this.generation && manual === this.manual && !this.screenOff() && this.ports.reading();
  }

  /** The window in front now, or the nearest one behind a window of ours. */
  async lookTarget(): Promise<LookTarget> {
    const current = this.manualRead();
    if (!current()) return { why: 'paused' };
    const r = await this.guardedSample(current);
    if (!current() || (r.ok && r.result.locked)) return { why: 'paused' };
    if (!r.ok || r.result.secure_input !== false) return { why: 'secure_input' };
    const front = r.result.front;
    const list = await this.ports.helper.request('windows.list', { layer0_only: true, include_titles: false });
    if (!current()) return { why: 'paused' };
    const windows = list.ok ? decodeWindows(list.result) : [], own = this.ports.ownPids();
    const behind = front !== null && own.includes(front.pid);
    const windowId = behind
      ? windows.find((w) => !own.includes(w.pid) && w.bounds.width >= LOOK_MIN_SIDE && w.bounds.height >= LOOK_MIN_SIDE)?.windowId
      : front?.window?.window_id;
    const listed = windows.find((w) => w.windowId === windowId);
    if (windowId === undefined || listed === undefined) return { why: 'no_focus' };
    const w = (await this.windowNow(windowId, current))?.window;
    if (!current()) return { why: 'paused' };
    if (w?.secureInput) return { why: 'secure_input' };
    const axTrusted = await this.axTrusted();
    // Everything below is read after the last wait: a stop, the plug-in or the screen turned off, or rules saved during it hold.
    if (!current()) return { why: 'paused' };
    if (w === undefined || w.window.pid !== listed.pid) return { why: 'no_focus' };
    const why = lookRefusal(w, { rules: this.ports.blacklist(), ownPids: own, axTrusted, allowImages: this.ports.policy().allowImages,
      readPlugin: this.ports.reading(), screenOff: this.screenOff() });
    if (why !== null) return { why };
    const { app, bundleId, title } = w.window;
    return { title: title || app || i18n.t('appMain:context.frontWindow'), window: { window_id: windowId, pid: listed.pid, app, bundle_id: bundleId, title } };
  }

  /** For `hotkey_selection`: the front app's selected text, else the clipboard's, after the secure
   *  input, blacklist and incognito checks of the window in front now, made again after the selection read; and the front
   *  app's name. */
  async readSelection(): Promise<{ decision: SelectionDecision; app: string | null }> {
    const current = this.manualRead();
    const stopped = { decision: { kind: 'refused' as const, message: i18n.t('appCommon:look.why.paused') }, app: null };
    if (!current()) return stopped;
    const before = await this.frontNow(current);
    if (!before || !current()) return stopped;
    const { secureInput, front } = before;
    let locked = false;
    const pid = front?.window.pid ?? null;
    const decision = await decideSelection(
      secureInput ? 'secure_input' : selectionBlockReason(front, this.ports.blacklist(), this.ports.ownPids()),
      async () => {
        if (pid === null) return null;
        const r = await this.ports.helper.request('ax.selected_text', { pid });
        return r.ok ? r.result : null;
      },
      async () => {
        if (!current()) return 'no_window';
        const again = await this.frontNow(current);
        if (!again) { locked = true; return 'no_window'; }
        if (again.secureInput) return 'secure_input';
        if (again.front?.window.windowId !== front?.window.windowId || again.front?.window.pid !== pid) return 'no_window';
        return selectionBlockReason(again.front, this.ports.blacklist(), this.ports.ownPids());
      },
      async () => {
        if (!current()) return null;
        const r = await this.ports.helper.request('clipboard.read', { first_only: true });
        return r.ok ? r.result.items[0] ?? null : null;
      });
    if (locked || !current()) return stopped;
    switch (decision.kind) {
      case 'read':
        this.ports.log(`SELECTION read source=${decision.read.source} chars=${scalarCount(decision.read.text)} truncated=${decision.read.truncated}`);
        break;
      case 'refused':
        this.ports.log(`SELECTION refused ${decision.message}`);
        break;
      case 'empty':
        this.ports.log('SELECTION empty');
        break;
    }
    return { decision, app: front?.window.app ?? null };
  }

  private seconds(): number {
    return this.ports.now() / 1000;
  }

  /** Apply saves before another read can start, including an off/on between attention beats. */
  settingsChanged(): void {
    if (!this.ports.reading()) this.manual++;
    if (this.mode !== 'off') this.refreshPolicy();
  }

  /** Local consent narrows on save even while agentd is still waiting for a restart. */
  private refreshPolicy(): void {
    const next = this.ports.policy();
    if (JSON.stringify(next) === JSON.stringify(this.policy)) return;
    this.policy = next;
    this.sampleKey = null;
    if (!next.allowText && this.observedPid != null) void this.observe(null);
    this.generation += 1;
    this.triggers = new CaptureTriggers();
    this.lastSent = new Map();
  }

  /** Moves the `context` watch to `pid`'s app; null stops it. */
  private async observe(pid: number | null): Promise<void> {
    if (pid === this.observedPid) return;
    this.observedPid = pid;
    this.watchAvailable = this.observesValue = false;
    this.cancelRetry?.();
    const r = await this.ports.axWatch.set(WATCH_ID, pid === null ? null : {
      pid,
      notifications: NOTIFICATIONS,
      onNotification: () => { if (this.observedPid === pid) this.textChanged(); },
    });
    this.watchResult(pid, r);
  }

  private watchResult(pid: number | null, r: HelperAnswer<'ax.watch'> | null): void {
    if (r === null || pid === null || this.observedPid !== pid) return;
    if (!r.ok) {
      const refusal = `pid=${pid} code=${r.error.code}`;
      if (refusal !== this.refusalLogged) this.ports.log(`CAPTURE ax.watch failed ${refusal}`);
      this.refusalLogged = refusal;
      this.cancelRetry = this.ports.after(WATCH_RETRY_MS, () => {
        this.observedPid = undefined;
        this.tick();
      });
      return;
    }
    this.watchAvailable = true;
    this.observesValue = !Array.isArray(r.result.subscribed) || r.result.subscribed.includes('value');
    this.tick();
  }

  /** The window in front now by the helper's `attention.sample`, with the browser state of the attention beat that shows
   *  the same window (the last one, else the next; for a window that may be private the next); null when no beat does. A helper that does not answer counts as
   *  secure input. */
  private async frontNow(current: () => boolean): Promise<{ secureInput: boolean; front: CaptureWindow | null } | null> {
    const r = await this.guardedSample(current);
    if (!current() || (r.ok && r.result.locked)) return null;
    if (!r.ok || await this.focusSecure(r)) return { secureInput: true, front: null };
    if (!current()) return null;
    const front = r.result.front, pid = front?.pid ?? null, windowId = front?.window?.window_id ?? null;
    const shows = (s: AttentionSample | null) => s !== null && (s.front?.pid ?? null) === pid && (s.front?.windowId ?? null) === windowId;
    const held = shows(this.sample) && !(this.ports.aware() && front !== null && mayBePrivate(front.app_id, front.exe));
    const s = held ? this.sample : await this.nextSample();
    if (!held && s?.secureInput) return { secureInput: true, front: null };
    return { secureInput: false, front: s !== null && shows(s) ? frontWindow({ ...s, secureInput: false }) : null };
  }

  /** Not signals_only: focus_role tells a focus the helper read from none at all. */
  private guardedSample(current: () => boolean): Promise<HelperAnswer<'attention.sample'>> {
    return sampleKnown(() => this.ports.helper.request('attention.sample', { include_media: false, guard_focus: true }),
      first => !first.locked && current());
  }

  /** A guarded `attention.sample` answer in secure input: `secure_input` not known false, or, with Accessibility granted, a
   *  focus the helper does not vouch for as no password field (`focus_clear`). Without Accessibility the macOS helper vouches
   *  for none. */
  private async focusSecure(r: HelperAnswer<'attention.sample'> & { ok: true }): Promise<boolean> {
    if (r.result.secure_input !== false) return true;
    if (r.result.focus_clear === true || r.result.focus_role === null) return false;
    return await this.axTrusted();
  }

  /** A system pause or a last beat locked or asleep. */
  private screenOff(): boolean {
    const s = this.sample;
    return this.suspended || (s !== null && (s.locked || s.asleep));
  }

  /** AXIsProcessTrusted: `permissions.status`'s accessibility (Windows has none to grant). */
  private async axTrusted(): Promise<boolean> {
    const r = await this.ports.helper.request('permissions.status', { kinds: ['accessibility'] });
    return r.ok && (r.result.accessibility === 'granted' || r.result.accessibility === 'notApplicable');
  }

  /** screen-context's windowNow over `windows.list`, judged now by one guarded `attention.sample`, or for a browser window by
   *  one before and one after its browser is asked for its front tab, as a tab switch keeps the window id. The tab's answer
   *  stands only when it names `windowId` (browserState) and the same app was in front at both. */
  private async windowNow(windowId: number, current: () => boolean): Promise<ReturnType<typeof windowNow>> {
    if (!current()) return null;
    const list = await this.ports.helper.request('windows.list', { include_titles: true });
    if (!list.ok || !current()) return null;
    const windows = decodeWindows(list.result), w = windows.find((x) => x.windowId === windowId);
    if (!w) return null;
    let r = await this.guardedSample(current), browser: ReturnType<typeof browserState> | null = null;
    if (!current()) return null;
    const app = r.ok && !r.result.locked && r.result.secure_input === false ? this.askable(r, w) : null;
    if (app !== null && mayBePrivate(app.id, app.exe)) {
      let tab: HelperAnswer<'browser.front_tab'> | null = null;
      if (browserAsks(app.id)) {
        tab = await this.ports.helper.request('browser.front_tab', { app_id: app.id });
        if (!current()) return null;
        r = await this.guardedSample(current);
        if (!current()) return null;
        const now = this.askable(r, w);
        if (now?.id !== app.id || now.frontPid !== app.frontPid) tab = null;
      }
      browser = browserState({ appId: app.id, exe: app.exe }, tab, windowId);
    }
    // A helper that does not answer, a locked screen, and a last beat locked, asleep or in secure input count as secure input.
    const secure = !r.ok || r.result.locked || this.sample?.secureInput === true || await this.focusSecure(r);
    return windowNow(windows, windowId, browser, secure);
  }

  /** The app id of `w` and the front process, while `w` is the front app's focused window or a window of ours is in front;
   *  null otherwise. A window listed without its app id is judged by the app id of the front app that has it focused. */
  private askable(r: HelperAnswer<'attention.sample'>, w: RawWindow): { id: string; exe: string | null | undefined; frontPid: number } | null {
    const front = r.ok ? r.result.front : null;
    if (front === null) return null;
    const focused = front.pid === w.pid && (w.appId === null || front.app_id === w.appId) && front.window?.window_id === w.windowId;
    const id = focused ? front.app_id : this.ports.ownPids().includes(front.pid) ? w.appId : null;
    return id === null ? null : { id, exe: w.exe ?? (focused ? front.exe : null), frontPid: front.pid };
  }

  /** The next attention beat; null when none comes in time (locked, asleep or the sampler stopped). */
  private nextSample(): Promise<AttentionSample | null> {
    return new Promise((resolve) => {
      const finish = (s: AttentionSample | null) => {
        cancel();
        this.waiters.delete(finish);
        resolve(s);
      };
      const cancel = this.ports.after(SAMPLE_WAIT_MS, () => finish(null));
      this.waiters.add(finish);
      this.ports.refreshAttention();
    });
  }

  /** AX reads whichever window the app has focused when the read runs, so the text is sent
   *  only if `window` is still the front window and still allowed at the next beat; returns the window as it is then. */
  private async frontAfterRead(window: CaptureWindow, id: string): Promise<CaptureWindow | null> {
    const generation = this.generation;
    const s = await this.nextSample();
    // The wait is this shell's own: a stop or a consent change during it drops the text.
    if (!s || s.locked || s.asleep || generation !== this.generation) return null;
    const now = frontWindow(s);
    if (captureTargetChange(window, now, this.ports.blacklist(), this.ports.ownPids()) !== null) {
      this.ports.log(`CAPTURE text_dropped id=${id} window=${window.window.windowId ?? 0} reason=window_changed`);
      return null;
    }
    return now;
  }

  /** Sends start one after another, never two at once; a send whose work began under an older consent, `generation`, is
   *  dropped, with `stale` called. */
  private serially(body: () => Promise<void>, generation = this.generation, stale?: () => void): void {
    this.sending = this.sending.then(async () => {
      this.refreshPolicy();
      if (this.generation !== generation) return stale?.();
      await body();
    });
  }

  private tick(): void {
    if (this.mode !== 'automatic') return;
    this.refreshPolicy();
    const sample = this.sample, front = sample?.front ?? null;
    if (!sample || !front || front.windowId === null) {
      void this.observe(null);
      return;
    }
    const windowId = front.windowId;
    const window: CaptureWindow = { window: front, incognito: sample.frontIncognito, secureInput: sample.secureInput };
    const allowed = this.readGate(window, null) === null;
    void this.observe(allowed ? front.pid : null);
    if (!allowed || !this.watchAvailable) return;
    if (this.reading) {
      this.readAgain = true;
      return;
    }
    void this.automatic(window, windowId, sample.focusRole);
  }

  /** One tick's automatic read of the front window `windowId`, when the triggers fire. */
  private async automatic(window: CaptureWindow, windowId: number, focusRole: string | null): Promise<void> {
    const generation = this.generation, triggers = this.triggers;
    const front = window.window, bounds = this.sample?.frontBounds ?? null;
    const fire = this.triggers.update(this.seconds(), windowId, front.bundleId ?? front.app, focusRole, this.ports.user());
    if (!fire && !this.ports.user().absence) this.scheduleRead();
    if (!fire || front.pid === null) return;
    this.reading = true;
    try {
      const read = await this.axText(window, bounds, null);
      if (generation !== this.generation || !read || this.ports.user().paused) return;
      const { text, area } = read;
      // Checked before the beat frontAfterRead asks for, which an unchanged text does not need.
      const unchanged = this.sentBefore(window, text);
      triggers.readResult(unchanged);
      if (unchanged) return;
      this.serially(async () => {
        const target = await this.frontAfterRead(window, '-');
        // Another `triggers`: a pause came since the read, over or not.
        if (!target || triggers !== this.triggers) return;
        const result = await this.sendText(target, 'ax', null, text, generation, area);
        if (result !== null) this.ports.log(`CAPTURE text window=${windowId} source=ax chars=${scalarCount(text)} result=${resultText(result)}`);
      }, generation);
    } finally {
      this.reading = false;
      if (this.readAgain) {
        this.readAgain = false;
        this.tick();
      } else this.scheduleRead();
    }
  }

  /** observation is paused for `request`; null is an automatic read. */
  private paused(request: FeedRequest | null): boolean {
    return (request !== null && !request.current()) || this.pausedNow(request);
  }

  private pausedNow(request: FeedRequest | null): boolean {
    return request && userAsked(request.reason) ? !this.ports.reading() : this.ports.user().paused;
  }

  private requestedWindow(request: FeedRequest, generation: number): Promise<ReturnType<typeof windowNow>> {
    return this.windowNow(request.windowId, () => generation === this.generation && !this.screenOff() && !this.paused(request));
  }

  /** capture-rules' readGate for perception, with the settings and the screen as they are now. */
  private readGate(window: CaptureWindow, request: FeedRequest | null): ReturnType<typeof readGate> {
    const p = this.policy;
    return readGate(window, { purpose: 'perception', rules: this.ports.blacklist(), ownPids: this.ports.ownPids(),
      shareWindowText: p.allowText, paused: this.paused(request), screenOff: this.screenOff() });
  }

  /** `target`'s app's focused window, or with `windowBounds` its window of those CG bounds, in one read, with its
   *  text area in `window`; null for a read readGate refuses, a refused read or no single such window. */
  private async axText(target: CaptureWindow, window: Rect | null, request: FeedRequest | null, windowBounds?: Rect):
    Promise<{ text: string; area: Record<string, number> } | null> {
    if (this.readGate(target, request) !== null) return null;
    const r = await this.ports.helper.request('ax.window_text', { pid: target.window.pid, level: 'window', ...(windowBounds && { window_bounds: windowBounds }) });
    if (!r.ok || !r.result.matched) return null;
    return { text: r.result.text, area: textArea(r.result.text_rects, window) };
  }

  /** A capture of ours (screenshot or OCR) lights the capture indicator, which the attention sampler must not count. */
  private async capture<K extends 'capture.window' | 'ocr.recognize'>(op: K, params: Record<string, unknown>): Promise<HelperAnswer<K>> {
    this.own.note(1, this.ports.now());
    try {
      return await this.ports.helper.request(op, params);
    } finally {
      this.own.note(-1, this.ports.now());
    }
  }

  /** A feed request paused or cut off since `generation` is dropped before its next read or send. agentd waits for the
   *  answer, so it is told unless it stopped. */
  private dropped(request: FeedRequest, generation: number): boolean {
    const blocked = this.pausedNow(request) || this.screenOff();
    if (!blocked && request.current() && generation === this.generation) return false;
    if (!request.stopped()) this.refuse(request, 'request_dropped', blocked ? 'paused' : 'cut_off', blocked ? 'blocked' : 'capture_failed');
    return true;
  }

  /** Sends what was read of `window` in its turn, after one last look at whether it is there and allowed; `dropped` gets why not. */
  private sendChecked(request: FeedRequest, window: CaptureWindow, generation: number, dropped: (why: CaptureFailure) => void,
    send: () => Promise<ContextResult | null>): void {
    this.serially(async () => {
      const now = await this.requestedWindow(request, generation);
      const change = captureTargetChange(window, now?.window ?? null, this.ports.blacklist(), this.ports.ownPids());
      // Consent saved during that wait holds.
      this.refreshPolicy();
      if (this.dropped(request, generation)) return;
      if (change !== null) return dropped(change);
      this.logRequest(request, await send());
    }, generation, () => this.dropped(request, generation));
  }

  /** Logs why `request` is not answered, and reports `failure` when agentd waits for one. */
  private refuse(request: FeedRequest, what: string, reason: string, failure: CaptureFailure | null): void {
    this.ports.log(`CAPTURE ${what} id=${request.requestId} reason=${reason}`);
    if (failure !== null) this.reportFailure(request, failure);
  }

  /** Check at arrival too, so a request made while paused cannot sit in the queue until a resume. */
  private blocked(request: FeedRequest): boolean {
    const reason = this.screenOff() ? 'screen_off' : this.paused(request) ? 'paused' : null;
    if (reason === null) return false;
    const report = reason === 'paused' || request.mode === 'image' || request.reason === 'look_window';
    this.refuse(request, 'request_blocked', reason, report ? 'blocked' : null);
    return true;
  }

  private async handle(request: FeedRequest): Promise<void> {
    this.refreshPolicy();
    if (this.blocked(request)) return;
    // The image path never required the front window, so only a look_window text request takes its own branch.
    if (request.reason === 'look_window' && request.mode === 'text') return this.readWindowText(request);
    const image = request.mode === 'image';
    if (!allowsRequest(this.policy, request.mode, request.reason)) return this.refuse(request, 'request_blocked', 'local_policy', image ? 'blocked' : null);
    const generation = this.generation;
    const found = await this.requestedWindow(request, generation);
    this.refreshPolicy();
    if (this.dropped(request, generation)) return;
    if (!found) return this.refuse(request, 'request_dropped', 'no_window', image ? 'window_gone' : null);
    const window = found.window;
    // An image is not window text: it has its own consent.
    const reason = image ? captureBlockReason(window, this.ports.blacklist(), this.ports.ownPids()) : this.readGate(window, request);
    if (reason !== null) return this.refuse(request, 'request_blocked', reason, image ? 'blocked' : null);
    if (image) return this.answerWithImage(request, window);
    // AX reads the app's focused window, which is the requested one only when it is the front window.
    const trusted = request.mode === 'text' && this.sample?.front?.windowId === request.windowId && await this.axTrusted();
    this.refreshPolicy();
    if (this.dropped(request, generation)) return;
    return trusted ? this.answerWithText(request, window, found.bounds) : this.answerWithOCR(request, window);
  }

  private async answerWithText(request: FeedRequest, window: CaptureWindow, bounds: Rect): Promise<void> {
    const generation = this.generation;
    const read = await this.axText(window, bounds, request);
    if (this.dropped(request, generation)) return;
    // A failed AX read never silently broadens the requested content scope.
    if (!read) return this.refuse(request, 'request_blocked', 'ax_empty', null);
    this.serially(async () => {
      if (this.dropped(request, generation)) return;
      const target = await this.frontAfterRead(window, request.requestId);
      if (this.dropped(request, generation) || !target) return;
      this.logRequest(request, await this.sendText(target, 'ax', request, read.text, generation, read.area));
    }, generation, () => this.dropped(request, generation));
  }

  private async answerWithImage(request: FeedRequest, window: CaptureWindow): Promise<void> {
    const generation = this.generation;
    const shot = await this.capture('capture.window', { window_id: request.windowId, format: 'jpeg', max_long_side: 1280 });
    if (this.dropped(request, generation)) return;
    if (!shot.ok) return this.refuse(request, 'request_failed', `image ${shot.error.code}`, captureFailure(shot.error.code));
    this.sendChecked(request, window, generation, (why) => this.refuse(request, 'image_dropped', why, why), async () => {
      const body = contextImageBody(window, request.requestId, shot.result.image.data, this.ports.blacklist(), this.ports.ownPids());
      return body === null ? null : imageResult(await this.ports.post('/context/image', body), 202);
    });
  }

  private async answerWithOCR(request: FeedRequest, window: CaptureWindow): Promise<void> {
    if (this.ports.now() < this.ocrOffUntil) return this.reportFailure(request, 'capture_failed');
    const generation = this.generation;
    const r = await this.capture('ocr.recognize', { window_id: request.windowId });
    if (this.dropped(request, generation)) return;
    if (!r.ok) {
      if (r.error.code === 'ocr_unavailable') this.ocrOffUntil = this.ports.now() + OCR_OFF_MS;
      return this.refuse(request, 'request_failed', `${request.mode} ${r.error.code} ${r.error.message}`, captureFailure(r.error.code));
    }
    const { text } = r.result;
    // /context/text has no failure report, so a changed target only drops the text.
    this.sendChecked(request, window, generation, (why) => this.refuse(request, 'text_dropped', why, null),
      () => this.sendText(window, 'ocr', request, text, generation));
  }

  /** Reads the window agentd named, and reports every refusal so agentd can ask for an image: never OCR. */
  private async readWindowText(request: FeedRequest): Promise<void> {
    const generation = this.generation;
    const refuse = (failure: CaptureFailure) => this.refuse(request, 'request_blocked', failure, failure);
    // Refused before the window list, which carries every window's title, is read.
    if (!this.policy.allowText) return refuse('blocked');
    const found = await this.requestedWindow(request, generation);
    this.refreshPolicy();
    if (this.dropped(request, generation)) return;
    if (!found) return refuse('window_gone');
    const { window, bounds } = found;
    if (this.readGate(window, request) !== null) return refuse('blocked');
    const trusted = await this.axTrusted();
    this.refreshPolicy();
    if (this.dropped(request, generation)) return;
    if (!trusted) return refuse('ax_unavailable');
    const read = await this.axText(window, bounds, request, bounds);
    this.refreshPolicy();
    if (this.dropped(request, generation)) return;
    if (read === null) return refuse('ax_unavailable');
    if (read.text.trim() === '') return refuse('ax_empty');
    this.sendChecked(request, window, generation, refuse, () => this.sendText(window, 'ax', request, read.text, generation, read.area));
  }

  /** agentd reads a text or image request's failure from `/context/image`. It carries no window content, so the blacklist
   *  does not hold it back; `url_host` is null, as the window may be held back for its domain. */
  private reportFailure(request: FeedRequest, failure: CaptureFailure): void {
    this.serially(async () => {
      const result = imageResult(await this.ports.post('/context/image',
        { request_id: request.requestId, window_id: request.windowId, url_host: null, error: failure }), 200);
      this.ports.log(`CAPTURE request_failed_reported id=${request.requestId} error=${failure} result=${resultText(result)}`);
    });
  }

  /** The automatic read's text, as `w` would send it, is the window's last accepted text. */
  private sentBefore(w: CaptureWindow, text: string): boolean {
    const built = contextTextBody(w, 'ax', null, text, this.ports.blacklist(), this.ports.ownPids());
    return built !== null && this.lastSent.get(w.window.windowId!) === digest(built.signature);
  }

  /** Without a request, text equal to the window's last accepted text is not sent again. `generation`: the consent the
   *  read began under. */
  private async sendText(w: CaptureWindow, source: 'ax' | 'ocr', request: FeedRequest | null, text: string, generation: number,
    area: Record<string, number> = {}): Promise<ContextResult | null> {
    const built = contextTextBody(w, source, request?.requestId ?? null, text, this.ports.blacklist(), this.ports.ownPids());
    if (built === null) return null;
    const windowId = w.window.windowId!, signature = digest(built.signature);
    if (request === null && this.lastSent.get(windowId) === signature) return null;
    // A stop, a consent change, a pause or the screen off since the read sends nothing.
    this.refreshPolicy();
    if (generation !== this.generation || this.paused(request) || this.screenOff()) return null;
    const sent = this.lastSent;
    const result = textResult(await this.ports.post('/context/text', { ...built.body, ...area }));
    if (result.kind !== 'accepted' || generation !== this.generation || sent !== this.lastSent) return result;
    this.lastSent.delete(windowId);
    this.lastSent.set(windowId, signature);
    if (this.lastSent.size > RECENT_SIGNATURES) this.lastSent.delete(this.lastSent.keys().next().value!);
    return result;
  }

  private logRequest(request: FeedRequest, result: ContextResult | null): void {
    this.ports.log(`CAPTURE request id=${request.requestId} mode=${request.mode} result=${resultText(result)}`);
  }
}
