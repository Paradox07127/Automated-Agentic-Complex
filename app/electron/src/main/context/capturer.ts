// The screen context and selection capture over the platform helper: only screen awareness
// triggers automatic reads of the front window. Explicit feed requests are answered
// with a window's text, OCR text or screenshot (`/context/text`, `/context/image`). Logs metadata only, never window text,
// titles or URLs.
import { createHash } from 'node:crypto';
import {
  type AttentionSample, type BlacklistRules, browserAsks, browserState, decodeAttention, mayBePrivate, type RawWindow, type Rect, sampleKnown,
} from '../../common/attention.ts';
import { type CaptureWindow, captureBlockReason, readGate } from '../../common/capture-rules.ts';
import { decodeApps } from '../../common/computer-control.ts';
import { i18n } from '../../common/i18n.ts';
import type { HelperAnswer, HelperPort } from '../../common/push-to-talk.ts';
import {
  type AgentdReply, allowsOCR, allowsRequest, axObservation, type CaptureFailure,
  captureFailure, captureTargetChange, CaptureTriggers, ContextConsent, type ContextPolicy, type ContextResult, contextImageBody,
  contextTextBodies, decideSelection, decodeWindows, type FeedRequest, feedRequest, firstClipItem, frontWindow, imageFailureBody,
  imageResult, lookRefusal, type LookResult, lookResult, type LookTarget, namedWindow, type Observation, ocrObservation, OwnCapture,
  resultText, scalarCount, SELECTION_LIMIT, selectionBlockReason, type SelectionDecision, textResult, windowNow, windowReadPlan,
} from '../../common/screen-context.ts';
import type { AxWatchMux } from '../attention/ax-watch.ts';
import type { UserAnswer } from '../attention/sampler.ts';

export interface ContextPorts {
  helper: HelperPort;
  /** Shared `ax.watch` mux so ContextCapturer reuses ActivityRecorder's AXObserver. */
  axWatch: AxWatchMux;
  /** A POST to agentd; status 0 when agentd could not be reached. */
  post(path: string, body: Record<string, unknown>): Promise<AgentdReply>;
  /** `<agentd_state_dir>/blacklist.json`'s rules now. */
  blacklist(): BlacklistRules;
  /** Read at each tick, request and send: config.json's screen context settings (`contextPolicy`). */
  policy(): ContextPolicy;
  /** AttentionSampler.user: whether the user is away, when an absence ends and whether agentd's screen intake is paused,
   *  for the automatic reads. */
  user(): UserAnswer;
  /** Requests a fresh window snapshot from the shared sampler for capture validation. */
  refreshAttention(): void;
  /** This shell's processes (main and helper), never read. */
  ownPids(): readonly number[];
  /** A fresh snapshot id for an OCR read. */
  newId(): string;
  /** Unix milliseconds. */
  now(): number;
  /** Runs `fn` once after `ms` unless the returned function is called first. */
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
/** ContextCapturer.observe's notifications, under the helper's names. */
const NOTIFICATIONS = ['value', 'title', 'focus'];
const WATCH_ID = 'context';
const RECENT_SIGNATURES = 64;
/** Automatic reads whose text was not sent are logged as one count at most this often. */
const SKIPPED_LOG_MS = 60_000;
/** How long OCR stays off after the helper answered `ocr_unavailable`, unless a new helper says hello. */
const OCR_OFF_MS = 600_000;
/** With Accessibility granted, a refused `context` watch is asked again on the same app after this, doubled per refusal up to
 *  WATCH_RETRY_MAX_MS. */
const WATCH_RETRY_MS = 5_000;
const WATCH_RETRY_MAX_MS = 300_000;

const digest = (signature: string) => createHash('sha256').update(signature).digest('hex');

/** The side of textAreaRatio's grid cells, in the helper's screen units (points on macOS, physical pixels on Windows):
 *  about one line of text. */
const TEXT_AREA_CELL = 16;

type ObservationNode = Observation['nodes'][number];

/** The share (0–1) of `window` covered by nodes with a non-empty label or value and no child among `nodes`, counted
 *  over a grid of cells whose centre a node's box holds; null when no node has bounds. A node with children is a
 *  container, whose label names it rather than shows on screen. */
function textAreaRatio(nodes: readonly ObservationNode[], window: Rect): number | null {
  if (!nodes.some((n) => n.bounds !== null) || window.width <= 0 || window.height <= 0) return null;
  const parents = new Set(nodes.map((n) => n.parent));
  const cols = Math.ceil(window.width / TEXT_AREA_CELL), rows = Math.ceil(window.height / TEXT_AREA_CELL);
  const covered = new Uint8Array(cols * rows);
  // The first cell whose centre is at or after `at`, `at` measured from the window's edge.
  const cell = (at: number, count: number) => Math.min(count, Math.max(0, Math.ceil(at / TEXT_AREA_CELL - 0.5)));
  for (const n of nodes) {
    if (n.bounds === null || parents.has(n.id) || !(n.label?.trim() || n.value?.trim())) continue;
    const [x, y, width, height] = n.bounds;
    const c0 = cell(x - window.x, cols), c1 = cell(x + width - window.x, cols);
    const r0 = cell(y - window.y, rows), r1 = cell(y + height - window.y, rows);
    for (let r = r0; r < r1; r++) covered.fill(1, r * cols + c0, r * cols + Math.max(c0, c1));
  }
  return covered.reduce((sum, v) => sum + v, 0) / covered.length;
}

/** `/context/text`'s fields for a whole-window read's nodes in `window`, or none. */
function textArea(nodes: readonly ObservationNode[], level: string, window: Rect | null): Record<string, number> {
  const ratio = level === 'window' && window !== null ? textAreaRatio(nodes, window) : null;
  return ratio === null ? {} : { text_area_ratio: ratio, window_area: window!.width * window!.height };
}

export class ContextCapturer {
  private readonly ports: ContextPorts;
  private readonly consent: ContextConsent;
  private readonly own = new OwnCapture();
  private triggers = new CaptureTriggers();
  /** The last accepted signature per window, for automatic reads. */
  private lastSent = new Map<number, string>();
  private mode: 'off' | 'manual' | 'automatic' = 'off';
  private pendingRequests = 0;
  /** The last tick found agentd's screen intake paused. */
  private intakeOff = false;
  private cancelRead: (() => void) | null = null;
  private watchAvailable = false;
  private observesValue = false;
  private sampleKey: string | null = null;
  private sample: AttentionSample | null = null;
  private waiters: ((s: AttentionSample | null) => void)[] = [];
  private reading = false;
  private readAgain = false;
  private sending: Promise<void> = Promise.resolve();
  /** The pid the `context` watch is on; undefined after a helper change, so the next observe() always sets the subscription. */
  private observedPid: number | null | undefined = null;
  /** The refused `context` watch on `pid`: refusals in a row, Accessibility granted then (null while asked or asking again),
   *  and when a tick asks again with that state unchanged. */
  private refusal: { pid: number; count: number; trusted: boolean | null; retryAt: number } | null = null;
  /** Cancels the tick at the refusal's `retryAt`. */
  private cancelRetry: (() => void) | null = null;
  private skipped = 0;
  private skippedSince = 0;
  private ocrOffUntil = -Infinity;
  /** The helper failure codes of OCR whose message is logged already. */
  private ocrFailures = new Set<string>();

  constructor(ports: ContextPorts) {
    this.ports = ports;
    this.consent = new ContextConsent(ports.policy());
  }

  private get policy(): ContextPolicy {
    return this.consent.policy;
  }

  /** blacklist.json's rules now, an incognito window refused whatever the file says. */
  private rules(): BlacklistRules {
    return { ...this.ports.blacklist(), incognito: true };
  }

  /** Each AttentionSampler sample (`onSample`). */
  update(sample: AttentionSample, freshWorkspace = true): void {
    this.sample = sample;
    if (freshWorkspace) {
      const waiters = this.waiters;
      this.waiters = [];
      for (const w of waiters) w(sample);
    }
    // A manual look needs a fresh sample and must notice a permission revoked and restored
    // mid-read. When idle it needs neither a settings read nor a front-window watch.
    if (this.mode === 'off' || (this.mode === 'manual' && !this.pendingRequests)) return;
    const previous = this.policy;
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
    if (key !== this.sampleKey || previous !== this.policy) {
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
    this.consent.invalidate();
    this.triggers = new CaptureTriggers();
    this.lastSent = new Map();
    this.mode = mode;
    this.sampleKey = null;
    if (mode === 'automatic') this.ports.refreshAttention();
  }

  /** Reads in flight are dropped and the watch stops. */
  /** On while agentd runs: automatic while `aware`, else manual. */
  agentd(running: boolean): void {
    if (running) this.start(this.ports.aware() ? 'automatic' : 'manual');
    else this.stop();
  }

  stop(): void {
    this.mode = 'off';
    this.consent.invalidate();
    this.cancelRead?.();
    this.cancelRead = null;
    this.cancelRetry?.();
    this.cancelRetry = null;
    this.readAgain = false;
    for (const notify of this.waiters.splice(0)) notify(null);
    void this.observe(null);
  }

  /** The helper said hello (true) or went (false); a new helper has no watches. */
  helper(_running: boolean): void {
    this.observedPid = undefined;
    this.refusal = null;
    this.cancelRetry?.();
    this.cancelRetry = null;
    this.watchAvailable = this.observesValue = false;
    this.sampleKey = null;
    this.ocrOffUntil = -Infinity;
    this.ocrFailures = new Set();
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

  /** Every `/feed` event; `request`s are handled only between `start()` and `stop()`. */
  feed(e: { event: string; data: string }): void {
    if (this.mode === 'off') return;
    const request = feedRequest(e);
    if (!request || (this.mode === 'manual' && request.reason !== 'look' && request.reason !== 'look_window')) return;
    this.pendingRequests++;
    void this.handle(request).then(() => this.sending).finally(() => { this.pendingRequests--; });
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
    const target = await this.lookTarget();
    if ('why' in target) return { kind: 'refused', why: target.why };
    return lookResult(await this.ports.say({ text: i18n.t('appCommon:look.ask'), source: 'text', look: true, look_window: target.window }), target.title);
  }

  /** The window in front now, or the nearest one behind a window of ours. */
  async lookTarget(): Promise<LookTarget> {
    const generation = this.consent.generation;
    if (!this.ports.reading() || this.screenOff()) return { why: 'paused' };
    const r = await sampleKnown(() => this.ports.helper.request('attention.sample', { include_media: false, guard_focus: true }));
    const raw = r.ok ? decodeAttention(r.result) : null;
    if (raw?.locked) return { why: 'paused' };
    if (raw === null || raw.secureInput) return { why: 'secure_input' };
    const list = await this.ports.helper.request('windows.list', { layer0_only: true, include_titles: false });
    const windows = list.ok ? decodeWindows(list.result) : [], own = this.ports.ownPids();
    const behind = raw.front !== null && own.includes(raw.front.pid);
    const windowId = behind
      ? windows.find((w) => !own.includes(w.pid) && w.bounds.width >= LOOK_MIN_SIDE && w.bounds.height >= LOOK_MIN_SIDE)?.windowId
      : raw.front?.window?.windowId;
    const listed = windows.find((w) => w.windowId === windowId);
    if (windowId === undefined || listed === undefined) return { why: 'no_focus' };
    const w = (await this.windowNow(windowId))?.window;
    const axTrusted = await this.axTrusted();
    // Everything below is read after the last wait: a stop, the plug-in or the screen turned off, or rules saved during it hold.
    if (generation !== this.consent.generation) return { why: 'paused' };
    if (w === undefined || w.window.pid !== listed.pid) return { why: 'no_focus' };
    const why = lookRefusal(w, { rules: this.rules(), ownPids: own, axTrusted, allowImages: this.ports.policy().allowImages,
      paused: this.ports.user().paused, readPlugin: this.ports.reading(), screenOff: this.screenOff() });
    if (why !== null) return { why };
    const { app, bundleId, title } = w.window;
    return { title: title || app || i18n.t('appMain:context.frontWindow'), window: { window_id: windowId, pid: listed.pid, app, bundle_id: bundleId, title } };
  }

  /** For `hotkey_selection`: the front app's selected text, else the clipboard's, after the secure
   *  input, blacklist and incognito checks of the window in front now, made again after the selection read; and the front
   *  app's name. */
  async readSelection(): Promise<{ decision: SelectionDecision; app: string | null }> {
    const { secureInput, front } = await this.frontNow();
    const pid = front?.window.pid ?? null;
    const exe = secureInput || pid === null ? null : await this.exeOf(pid);
    const decision = await decideSelection(secureInput,
      secureInput ? null : selectionBlockReason(front, this.rules(), this.ports.ownPids(), exe),
      async () => {
        if (pid === null) return null;
        const r = await this.ports.helper.request('ax.selected_text', { pid });
        return r.ok ? r.result.text : null;
      },
      async () => {
        const again = await this.frontNow();
        if (again.secureInput) return 'secure_input';
        if (again.front?.window.windowId !== front?.window.windowId || again.front?.window.pid !== pid) return 'no_window';
        return selectionBlockReason(again.front, this.rules(), this.ports.ownPids(), exe);
      },
      async () => {
        const r = await this.ports.helper.request('clipboard.read', { first_only: true });
        return r.ok ? firstClipItem(r.result) : null;
      },
      SELECTION_LIMIT);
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

  /** Local consent narrows on save even while agentd is still waiting for a restart. */
  private refreshPolicy(): void {
    if (!this.consent.configure(this.ports.policy())) return;
    this.triggers = new CaptureTriggers();
    this.lastSent = new Map();
  }

  /** Moves the `context` watch to `pid`'s app; null stops it. */
  private async observe(pid: number | null): Promise<void> {
    if (pid === this.observedPid) return;
    this.observedPid = pid;
    this.watchAvailable = this.observesValue = false;
    if (this.refusal?.pid !== pid) this.refusal = null;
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
      this.ports.log(`CAPTURE ax.watch failed pid=${pid} code=${r.error.code}`);
      void this.refused(pid);
      return;
    }
    this.refusal = null;
    this.watchAvailable = true;
    this.observesValue = !Array.isArray(r.result.subscribed) || r.result.subscribed.includes('value');
    this.tick();
  }

  /** Notes the refused watch on `pid` for retryWatch. */
  private async refused(pid: number): Promise<void> {
    const count = this.refusal?.pid === pid ? this.refusal.count + 1 : 1;
    const refusal = { pid, count, trusted: null as boolean | null, retryAt: Infinity };
    this.refusal = refusal;
    const trusted = await this.axTrusted();
    if (this.refusal !== refusal) return;
    refusal.trusted = trusted;
    const wait = Math.min(WATCH_RETRY_MS * 2 ** (count - 1), WATCH_RETRY_MAX_MS);
    if (trusted) refusal.retryAt = this.ports.now() + wait;
    // An unchanged sample ticks nothing, so the wait ends in a tick of its own; without Accessibility each such tick asks
    // whether it was granted since, at doubling waits.
    const arm = (ms: number) => {
      this.cancelRetry = this.ports.after(ms, () => {
        this.cancelRetry = null;
        if (this.refusal !== refusal) return;
        this.tick();
        if (!trusted) arm(Math.min(ms * 2, WATCH_RETRY_MAX_MS));
      });
    };
    this.cancelRetry?.();
    arm(wait);
  }

  /** A tick on `pid`, whose watch was refused, asks again once Accessibility's state changed or, while granted, the wait
   *  is over. */
  private async retryWatch(pid: number | null): Promise<void> {
    const refusal = this.refusal;
    if (refusal === null || refusal.pid !== pid || refusal.trusted === null) return;
    if (this.ports.now() < refusal.retryAt) {
      if (refusal.trusted) return;
      refusal.trusted = null;
      const trusted = await this.axTrusted();
      if (this.refusal !== refusal) return;
      refusal.trusted = false;
      if (!trusted) return;
    }
    refusal.trusted = null;
    if (this.observedPid !== pid) return;
    this.observedPid = undefined;
    this.tick();
  }

  /** The window in front now by the helper's `attention.sample`, with the browser state of the attention beat that shows
   *  the same window (the last one, else the next; for a window that may be private the next); null when no beat does. A helper that does not answer counts as
   *  secure input. */
  private async frontNow(): Promise<{ secureInput: boolean; front: CaptureWindow | null }> {
    const r = await sampleKnown(() => this.ports.helper.request('attention.sample', { include_media: false, guard_focus: true }));
    if (!r.ok || await this.guardedSecure(r)) return { secureInput: true, front: null };
    const raw = decodeAttention(r.result);
    const pid = raw.front?.pid ?? null, windowId = raw.front?.window?.windowId ?? null;
    const shows = (s: AttentionSample | null) => s !== null && (s.front?.pid ?? null) === pid && (s.front?.windowId ?? null) === windowId;
    const held = shows(this.sample) && !(this.ports.aware() && mayBePrivate(raw.front?.appId));
    const s = held ? this.sample : await this.nextSample();
    if (!held && s?.secureInput) return { secureInput: true, front: null };
    return { secureInput: false, front: s !== null && shows(s) ? frontWindow({ ...s, secureInput: false }) : null };
  }

  /** Secure input through a guarded `attention.sample`, which the Windows helper answers true while UI Automation cannot
   *  tell; a helper that does not answer `false`, a locked screen, and a last beat locked, asleep or in secure input count
   *  as secure input. */
  private async secureInputNow(): Promise<boolean> {
    // Not signals_only: focus_role tells a focus the helper read from none at all.
    const r = await sampleKnown(() => this.ports.helper.request('attention.sample', { include_media: false, guard_focus: true }));
    return !r.ok || r.result.locked || this.screenOff() || this.sample?.secureInput === true || await this.guardedSecure(r);
  }

  /** A guarded `attention.sample` answer in secure input: `secure_input` not known false, or, with Accessibility granted, a
   *  focus the helper does not vouch for as no password field (`focus_clear`). Without Accessibility the macOS helper vouches
   *  for none. */
  private async guardedSecure(r: HelperAnswer<'attention.sample'> & { ok: true }): Promise<boolean> {
    if (r.result.secure_input !== false) return true;
    if (r.result.focus_clear === true || r.result.focus_role === null || r.result.focus_role === undefined) return false;
    return await this.axTrusted();
  }

  /** The last beat is locked or asleep. */
  private screenOff(): boolean {
    const s = this.sample;
    return s !== null && (s.locked || s.asleep);
  }

  /** The program file name of process `pid` by `apps.running` (Windows only); null when the helper does not give one. */
  private async exeOf(pid: number): Promise<string | null> {
    const r = await this.ports.helper.request('apps.running', { pid });
    return r.ok ? decodeApps(r.result).find((a) => a.pid === pid)?.exe ?? null : null;
  }

  /** AXIsProcessTrusted: `permissions.status`'s accessibility (Windows has none to grant). */
  private async axTrusted(): Promise<boolean> {
    const r = await this.ports.helper.request('permissions.status', {});
    return r.ok && (r.result.accessibility === 'granted' || r.result.accessibility === 'notApplicable');
  }

  /** screen-context's windowNow over `windows.list`, judged now: by secureInputNow, and a browser window by its browser's
   *  front tab, as a tab switch keeps the window id. */
  private async windowNow(windowId: number): Promise<ReturnType<typeof windowNow>> {
    const list = await this.ports.helper.request('windows.list', { include_titles: true });
    if (!list.ok) return null;
    const windows = decodeWindows(list.result);
    const [secureInput, browser] = await Promise.all([this.secureInputNow(), this.browserNow(windows, windowId)]);
    return windowNow(windows, windowId, browser, secureInput);
  }

  /** `browser.front_tab` of the listed window `windowId`'s browser, whatever screen awareness says; null when no browser
   *  is asked about it. The answer stands only while that browser is the front app with `windowId` its focused window, both
   *  before the ask and after it, and only when it names `windowId` (browserState). A window listed without its app id is
   *  judged by the app id of the front app that has it focused. */
  private async browserNow(windows: readonly RawWindow[], windowId: number): Promise<ReturnType<typeof browserState> | null> {
    const w = windows.find((x) => x.windowId === windowId);
    if (!w || (w.appId !== null && !browserAsks(w.appId))) return null;
    const appId = await this.focusedApp(w);
    if (!mayBePrivate(appId)) return null;
    const tab = browserAsks(appId) ? await this.ports.helper.request('browser.front_tab', { app_id: appId! }) : null;
    return browserState(appId, tab !== null && await this.focusedApp(w) === appId ? tab : null, w.windowId);
  }

  /** The app id of the front app in a guarded full `attention.sample` that has `w` its focused window, of `w`'s process and,
   *  when listed with one, of `w`'s app id; null otherwise. */
  private async focusedApp(w: RawWindow): Promise<string | null> {
    const r = await this.ports.helper.request('attention.sample', { include_media: false, guard_focus: true });
    const front = r.ok ? decodeAttention(r.result).front : null;
    return front !== null && front.pid === w.pid && (w.appId === null || front.appId === w.appId) && front.window?.windowId === w.windowId
      ? front.appId : null;
  }

  /** The next attention beat; null when none comes in time (locked, asleep or the sampler stopped). */
  private nextSample(): Promise<AttentionSample | null> {
    return new Promise((resolve) => {
      let done = false;
      let cancel = () => {};
      const finish = (s: AttentionSample | null) => {
        if (done) return;
        done = true;
        cancel();
        const index = this.waiters.indexOf(finish);
        if (index >= 0) this.waiters.splice(index, 1);
        resolve(s);
      };
      cancel = this.ports.after(SAMPLE_WAIT_MS, () => finish(null));
      this.waiters.push(finish);
      this.ports.refreshAttention();
    });
  }

  /** ContextCapturer.frontAfterRead: AX reads whichever window the app has focused when the read runs, so the text is sent
   *  only if `window` is still the front window and still allowed at the next beat; returns the window as it is then. */
  private async frontAfterRead(window: CaptureWindow, id: string): Promise<CaptureWindow | null> {
    const generation = this.consent.generation;
    const s = await this.nextSample();
    // The wait is this shell's own: a stop or a consent change during it drops the text.
    if (!s || s.locked || s.asleep || generation !== this.consent.generation) return null;
    const now = frontWindow(s);
    if (captureTargetChange(window, now, this.rules(), this.ports.ownPids()) !== null) {
      this.ports.log(`CAPTURE text_dropped id=${id} window=${window.window.windowId ?? 0} reason=window_changed`);
      return null;
    }
    return now;
  }

  /** Sends start one after another, never two at once; a send whose work began under an older consent, `generation`, is
   *  dropped. */
  private serially(body: () => Promise<void>, generation = this.consent.generation): void {
    this.sending = this.sending.then(async () => {
      this.refreshPolicy();
      if (this.consent.generation !== generation) return;
      await body();
    });
  }

  private tick(): void {
    if (this.mode !== 'automatic') return;
    this.refreshPolicy();
    const paused = this.ports.user().paused;
    // Resumed on the same window, its text is read and sent afresh.
    if (paused && !this.intakeOff) {
      this.triggers = new CaptureTriggers();
      this.lastSent = new Map();
    }
    this.intakeOff = paused;
    const sample = this.sample, front = sample?.front ?? null;
    if (this.policy.level === 'status' || !sample || !front || front.windowId === null) {
      void this.observe(null);
      return;
    }
    const windowId = front.windowId;
    const window: CaptureWindow = { window: front, incognito: sample.frontIncognito, secureInput: sample.secureInput };
    const allowed = this.readGate(window).refusal === null;
    void this.observe(allowed ? front.pid : null);
    if (allowed && !this.watchAvailable) void this.retryWatch(front.pid);
    if (!allowed || !this.watchAvailable) return;
    if (this.reading) {
      this.readAgain = true;
      return;
    }
    void this.automatic(window, windowId, sample.focusRole);
  }

  /** One tick's automatic read of the front window `windowId`, when the triggers fire. */
  private async automatic(window: CaptureWindow, windowId: number, focusRole: string | null): Promise<void> {
    const generation = this.consent.generation, level = this.policy.level;
    const front = window.window, bounds = this.sample?.frontBounds ?? null;
    const fire = this.triggers.update(this.seconds(), windowId, front.bundleId ?? front.app, focusRole, this.ports.user());
    if (!fire && !this.ports.user().absence) this.scheduleRead();
    if (!fire || front.pid === null) return;
    this.reading = true;
    try {
      const read = await this.axText(window, level, bounds);
      if (generation !== this.consent.generation || !allowsOCR(this.policy) || !read || this.ports.user().paused) return;
      const { observation, area } = read;
      // Checked before the beat frontAfterRead asks for, which an unchanged text does not need.
      const unchanged = this.sentBefore(window, observation);
      this.triggers.readResult(unchanged);
      if (unchanged) return this.noteSkipped();
      this.serially(async () => {
        if (generation !== this.consent.generation || !allowsOCR(this.policy)) return;
        const target = await this.frontAfterRead(window, '-');
        if (!target || this.ports.user().paused) return;
        const result = await this.sendText(target, observation.text, 'ax', null, observation, generation, area);
        if (result === null) return this.noteSkipped();
        this.ports.log(`CAPTURE text window=${windowId} source=ax chars=${scalarCount(observation.text)} result=${resultText(result)}`);
      }, generation);
    } finally {
      this.reading = false;
      if (this.readAgain) {
        this.readAgain = false;
        this.tick();
      } else this.scheduleRead();
    }
  }

  /** capture-rules' readGate for perception, with the settings and the screen as they are now. */
  private readGate(window: CaptureWindow): ReturnType<typeof readGate> {
    const p = this.policy;
    return readGate(window, { purpose: 'perception', rules: this.rules(), ownPids: this.ports.ownPids(),
      shareWindowText: p.allowText, paused: this.ports.user().paused, screenOff: this.screenOff(), redact: p.redact });
  }

  /** `target`'s app's focused window, or with `windowBounds` its window of those CG bounds, at `level` in one read, with its
   *  text area in `window`; null for a read readGate refuses, a refused read or no single such window. */
  private async axText(target: CaptureWindow, level: string, window: Rect | null, windowBounds?: Rect):
    Promise<{ observation: Observation; area: Record<string, number> } | null> {
    const gate = this.readGate(target);
    if (gate.refusal !== null) return null;
    const r = await this.ports.helper.request('ax.window_text', { pid: target.window.pid, level, ...(windowBounds && { window_bounds: windowBounds }) });
    if (!r.ok) return null;
    const read = axObservation(r.result, gate.redact);
    if (!read.matched) return null;
    return { observation: read.observation, area: textArea(read.observation.nodes, level, window) };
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

  /** A feed request whose intake paused since it came is dropped before its next read or send, and reported as `handle`
   *  reports one that came paused. */
  private pausedSince(request: FeedRequest, window: CaptureWindow): boolean {
    if (!this.ports.user().paused) return false;
    this.ports.log(`CAPTURE request_dropped id=${request.requestId} reason=paused`);
    this.reportFailure(request, window, 'permission_denied');
    return true;
  }

  private async handle(request: FeedRequest): Promise<void> {
    this.refreshPolicy();
    const log = this.ports.log, id = request.requestId;
    if (this.ports.user().paused) {
      log(`CAPTURE request_blocked id=${id} reason=paused`);
      return this.reportFailure(request, namedWindow(request.windowId), 'permission_denied');
    }
    // The image path never required the front window, so only a look_window text request takes its own branch.
    if (request.reason === 'look_window' && request.mode === 'text') return this.readWindowText(request);
    if (!allowsRequest(this.policy, request.mode, request.reason)) {
      log(`CAPTURE request_blocked id=${id} reason=local_policy`);
      if (request.mode === 'image') this.reportFailure(request, namedWindow(request.windowId), 'permission_denied');
      return;
    }
    if (this.reading) {
      log(`CAPTURE request_dropped id=${id} reason=read_busy`);
      if (request.mode === 'image') this.reportFailure(request, namedWindow(request.windowId), 'capture_failed');
      return;
    }
    const generation = this.consent.generation;
    const found = await this.windowNow(request.windowId);
    if (generation !== this.consent.generation || this.pausedSince(request, found?.window ?? namedWindow(request.windowId))) return;
    if (!found) {
      log(`CAPTURE request_dropped id=${id} reason=no_window`);
      if (request.mode === 'image') this.reportFailure(request, namedWindow(request.windowId), 'window_gone');
      return;
    }
    const window = found.window;
    const isFront = this.sample?.front?.windowId === request.windowId;
    // An image is not window text: it has its own consent.
    const reason = request.mode === 'image' ? captureBlockReason(window, this.rules(), this.ports.ownPids()) : this.readGate(window).refusal;
    if (reason !== null) {
      log(`CAPTURE request_blocked id=${id} reason=${reason}`);
      if (request.mode === 'image') this.reportFailure(request, window, 'permission_denied');
      return;
    }
    switch (request.mode) {
      case 'text':
        // AX reads the app's focused window, which is the requested one only when it is the front window.
        if (!isFront || !(await this.axTrusted())) {
          if (allowsOCR(this.policy) && (isFront || this.policy.level === 'window')) return this.answerWithOCR(request, window);
          return log(`CAPTURE request_blocked id=${id} reason=ax_unavailable`);
        }
        return this.answerWithText(request, window, found.bounds);
      case 'ocr':
        // The focused level reads only the front window, by AX or by OCR.
        if (!isFront && this.policy.level !== 'window') return log(`CAPTURE request_blocked id=${id} reason=local_policy`);
        return this.answerWithOCR(request, window);
      case 'image':
        return this.answerWithImage(request, window);
      default:
        log(`CAPTURE request_dropped id=${id} reason=unknown_mode`);
    }
  }

  private async answerWithText(request: FeedRequest, window: CaptureWindow, bounds: Rect): Promise<void> {
    if (this.reading) return this.ports.log(`CAPTURE request_dropped id=${request.requestId} reason=read_busy`);
    this.reading = true;
    const generation = this.consent.generation, level = this.policy.level;
    try {
      if (this.pausedSince(request, window)) return;
      const read = await this.axText(window, level, bounds);
      if (this.pausedSince(request, window) || generation !== this.consent.generation || !allowsOCR(this.policy)) return;
      if (!read) {
        // A failed AX read never silently broadens the requested content scope.
        this.ports.log(`CAPTURE request_blocked id=${request.requestId} reason=ax_empty`);
        return;
      }
      const { observation, area } = read;
      this.serially(async () => {
        if (!allowsOCR(this.policy)) return;
        const target = await this.frontAfterRead(window, request.requestId);
        if (!target || this.pausedSince(request, window)) return;
        this.logRequest(request, await this.sendText(target, observation.text, 'ax', request.requestId, observation, generation, area));
      }, generation);
    } finally {
      this.reading = false;
    }
  }

  private async answerWithImage(request: FeedRequest, window: CaptureWindow): Promise<void> {
    if (this.reading) return this.ports.log(`CAPTURE request_dropped id=${request.requestId} reason=read_busy`);
    this.reading = true;
    const generation = this.consent.generation, id = request.requestId;
    try {
      if (this.pausedSince(request, window)) return;
      const shot = await this.capture('capture.window', { window_id: request.windowId, format: 'jpeg', max_long_side: 1280 });
      if (this.pausedSince(request, window)) return;
      if (!shot.ok) {
        this.ports.log(`CAPTURE request_failed id=${id} mode=image error=${shot.error.code}`);
        this.reportFailure(request, window, captureFailure(shot.error.code));
        return;
      }
      if (generation !== this.consent.generation || !allowsRequest(this.policy, 'image', request.reason)) return;
      const image = shot.result.image;
      const jpeg = image.format === 'jpeg' ? image.data : null;
      if (jpeg === null) {
        this.ports.log(`CAPTURE request_failed id=${id} mode=image error=jpeg_encode`);
        this.reportFailure(request, window, 'capture_failed');
        return;
      }
      const after = (await this.windowNow(request.windowId))?.window ?? null;
      if (this.pausedSince(request, window)) return;
      const change = captureTargetChange(window, after, this.rules(), this.ports.ownPids());
      if (change !== null) {
        this.ports.log(`CAPTURE image_dropped id=${id} reason=${change}`);
        this.reportFailure(request, window, change);
        return;
      }
      this.serially(async () => {
        if (!allowsRequest(this.policy, 'image', request.reason)) return;
        const now = (await this.windowNow(request.windowId))?.window ?? null;
        const changed = captureTargetChange(window, now, this.rules(), this.ports.ownPids());
        if (changed !== null) {
          this.ports.log(`CAPTURE image_dropped id=${id} reason=${changed}`);
          return this.reportFailure(request, window, changed);
        }
        // Consent saved during that wait holds.
        this.refreshPolicy();
        if (this.pausedSince(request, window) || generation !== this.consent.generation) return;
        const body = contextImageBody(window, id, jpeg, this.rules(), this.ports.ownPids());
        this.logRequest(request, body === null ? null : imageResult(await this.ports.post('/context/image', body), 202));
      }, generation);
    } finally {
      this.reading = false;
    }
  }

  private async answerWithOCR(request: FeedRequest, window: CaptureWindow): Promise<void> {
    if (!allowsOCR(this.policy)) return;
    if (this.reading) {
      this.ports.log(`CAPTURE request_dropped id=${request.requestId} reason=read_busy`);
      return this.reportFailure(request, window, 'capture_failed');
    }
    if (this.ports.now() < this.ocrOffUntil) return this.reportFailure(request, window, 'capture_failed');
    this.reading = true;
    const generation = this.consent.generation, id = request.requestId;
    try {
      if (this.pausedSince(request, window)) return;
      const r = await this.capture('ocr.recognize', { window_id: request.windowId });
      if (this.pausedSince(request, window)) return;
      if (!r.ok) {
        const code = r.error.code, message = (r.error as { message?: unknown }).message;
        const first = !this.ocrFailures.has(code);
        this.ocrFailures.add(code);
        this.ports.log(`CAPTURE request_failed id=${id} mode=${request.mode} error=${code}${first ? ` message=${String(message ?? '')}` : ''}`);
        if (code === 'ocr_unavailable') this.ocrOffUntil = this.ports.now() + OCR_OFF_MS;
        this.reportFailure(request, window, captureFailure(code));
        return;
      }
      if (generation !== this.consent.generation || !allowsOCR(this.policy)) return;
      const observation = ocrObservation(r.result, this.ports.newId(), this.policy.redact);
      // /context/text has no failure report, so a changed target only drops the text.
      const after = (await this.windowNow(request.windowId))?.window ?? null;
      if (this.pausedSince(request, window)) return;
      const change = captureTargetChange(window, after, this.rules(), this.ports.ownPids());
      if (change !== null) {
        this.ports.log(`CAPTURE text_dropped id=${id} reason=${change}`);
        return;
      }
      this.serially(async () => {
        if (!allowsOCR(this.policy)) return;
        const now = (await this.windowNow(request.windowId))?.window ?? null;
        if (captureTargetChange(window, now, this.rules(), this.ports.ownPids()) !== null) return;
        if (this.pausedSince(request, window) || generation !== this.consent.generation) return;
        this.logRequest(request, await this.sendText(window, observation.text, 'ocr', id, observation, generation));
      }, generation);
    } finally {
      this.reading = false;
    }
  }

  /** Reads the window agentd named at the level the policy allows for it, and reports every refusal so agentd can ask
   *  for an image. */
  private async readWindowText(request: FeedRequest): Promise<void> {
    const id = request.requestId, generation = this.consent.generation;
    // Refused before the window list, which carries every window's title, is read.
    if (!allowsOCR(this.policy)) {
      this.ports.log(`CAPTURE request_blocked id=${id} reason=permission_denied`);
      return this.reportFailure(request, namedWindow(request.windowId), 'permission_denied');
    }
    const found = await this.windowNow(request.windowId);
    if (generation !== this.consent.generation) return;
    const window = found?.window ?? namedWindow(request.windowId);
    const plan = windowReadPlan(found !== null, this.policy, this.sample?.front?.windowId === request.windowId,
      found ? this.readGate(found.window).refusal : null, await this.axTrusted());
    if (this.pausedSince(request, window)) return;
    if (typeof plan === 'string' || !found) {
      const failure = typeof plan === 'string' ? plan : 'window_gone';
      this.ports.log(`CAPTURE request_blocked id=${id} reason=${failure}`);
      return this.reportFailure(request, window, failure);
    }
    if (generation !== this.consent.generation) return;
    const read = await this.axText(found.window, plan.level, found.bounds, found.bounds);
    if (this.pausedSince(request, window)) return;
    let refusal: CaptureFailure | null;
    if (read === null) refusal = 'ax_unavailable';
    else if (read.observation.text.trim() === '') refusal = 'ax_empty';
    else if (generation !== this.consent.generation || !allowsRequest(this.policy, 'text')) refusal = 'permission_denied';
    else refusal = captureTargetChange(window, (await this.windowNow(request.windowId))?.window ?? null, this.rules(), this.ports.ownPids());
    // A stop or a consent change during that wait drops what was read, its nodes with it.
    this.refreshPolicy();
    if (refusal === null && generation !== this.consent.generation) refusal = 'permission_denied';
    if (this.pausedSince(request, window)) return;
    if (read === null || refusal !== null) {
      const failure = refusal ?? 'ax_unavailable';
      this.ports.log(`CAPTURE request_blocked id=${id} reason=${failure}`);
      return this.reportFailure(request, window, failure);
    }
    const { observation, area } = read;
    this.serially(async () => {
      const change = allowsRequest(this.policy, 'text')
        ? captureTargetChange(window, (await this.windowNow(request.windowId))?.window ?? null, this.rules(), this.ports.ownPids())
        : 'permission_denied';
      if (this.pausedSince(request, window)) return;
      if (change !== null) {
        this.ports.log(`CAPTURE request_blocked id=${id} reason=${change}`);
        return this.reportFailure(request, window, change);
      }
      this.logRequest(request, await this.sendText(window, observation.text, 'ax', id, observation, generation, area));
    }, generation);
  }

  /** agentd reads a text or image request's failure from `/context/image`. */
  private reportFailure(request: FeedRequest, window: CaptureWindow, failure: CaptureFailure): void {
    this.serially(async () => {
      const body = imageFailureBody(window, request.requestId, failure);
      const result = body === null ? null : imageResult(await this.ports.post('/context/image', body), 200);
      this.ports.log(`CAPTURE request_failed_reported id=${request.requestId} error=${failure} result=${resultText(result)}`);
    });
  }

  /** The automatic read's text, as `w` would send it, is the window's last accepted text. */
  private sentBefore(w: CaptureWindow, observation: Observation): boolean {
    const built = contextTextBodies(w, observation.text, 'ax', null, observation, this.policy.redact, this.rules(), this.ports.ownPids());
    const windowId = w.window.windowId;
    return built !== null && windowId !== null && this.lastSent.get(windowId) === digest(built.signature);
  }

  private noteSkipped(): void {
    const now = this.ports.now();
    if (this.skipped === 0) this.skippedSince = now;
    this.skipped += 1;
    if (now - this.skippedSince < SKIPPED_LOG_MS) return;
    this.ports.log(`CAPTURE text skipped n=${this.skipped}`);
    this.skipped = 0;
  }

  /** Without a request id, text equal to the window's last accepted text is not sent again. `area` goes on every page.
   *  `generation`: the consent the read began under. */
  private async sendText(w: CaptureWindow, text: string, source: 'ax' | 'ocr', requestId: string | null,
    observation: Observation, generation: number, area: Record<string, number> = {}): Promise<ContextResult | null> {
    const built = contextTextBodies(w, text, source, requestId, observation, this.policy.redact, this.rules(), this.ports.ownPids());
    const windowId = w.window.windowId;
    if (built === null || windowId === null) return null;
    const signature = digest(built.signature);
    if (requestId === null && this.lastSent.get(windowId) === signature) return null;
    let result: ContextResult = { kind: 'accepted' };
    for (const body of built.bodies) {
      // A stop, a consent change, a pause, the screen off or rules saved since the read send no further page.
      this.refreshPolicy();
      if (generation !== this.consent.generation || this.ports.user().paused || this.screenOff()
        || captureBlockReason(w, this.rules(), this.ports.ownPids()) !== null) return null;
      result = textResult(await this.ports.post('/context/text', { ...body, ...area }));
      if (result.kind !== 'accepted') break;
    }
    if (result.kind === 'accepted') {
      this.lastSent.delete(windowId);
      this.lastSent.set(windowId, signature);
      if (this.lastSent.size > RECENT_SIGNATURES) this.lastSent.delete(this.lastSent.keys().next().value!);
    }
    return result;
  }

  private logRequest(request: FeedRequest, result: ContextResult | null): void {
    this.ports.log(`CAPTURE request id=${request.requestId} mode=${request.mode} result=${resultText(result)}`);
  }
}
