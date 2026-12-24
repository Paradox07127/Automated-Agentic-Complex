// User-initiated collaboration only: the shared pictures of the displays, or of the front window alone.
import { createHash } from 'node:crypto';
import type { CollaborationState } from '../../../../../protocol/ui-bridge/desktop.mts';
import { collaborationState } from './summary.ts';
import { FrameReader } from './frame-reader.ts';
import { FrameChanges, type DecodePixels } from './changes.ts';
import type { PageAnchor, PageFit, PageSurface } from './page-surface.ts';
import { barFocusSafe, focusClear, type FrameHub, type DesktopFrame, type OnlyWindow, type Share } from './frames.ts';
import { type AttentionSample, type AttentionWindow, type BlacklistRules, decodeRect, mayBePrivate, type Rect, type Tab, windowTab } from '../../common/attention.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { type PanelRequest, RESPONDING_PHASES, sameBounds } from '../../common/capture.ts';
import { readGate } from '../../common/capture-rules.ts';
import type { HelperPort } from '../../common/push-to-talk.ts';
import { type AgentdReply, OwnCapture } from '../../common/screen-context.ts';
import { finite, parseJson } from '../../common/json.ts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';

export interface LiveStreamPorts {
  changed(state: CollaborationState): void;
  pixels: DecodePixels;
  measurePage(at: PageAnchor, surface: PageSurface): PageFit | undefined;
  frames?: Pick<FrameHub, 'share'>;
  panel(id: string | null, scope: CollaborationState['scope'], standby?: boolean): void;
  panelFocused(): boolean;
  allowText(): boolean;
  notice(code: string, request?: PanelRequest): void;
  helper: HelperPort;
  agentd: Pick<AgentdApi, 'json'>;
  /** Subscribes to agentd's `/feed` events and to its reloads after a gap or reset; returns the unsubscribe. */
  feed(onEvent: (e: { event: string; data: string }) => void, onReload: () => void): () => void;
  enabled(): boolean;
  blacklist(): BlacklistRules;
  /** This shell's processes (main and helper), never streamed. */
  ownPids(): readonly number[];
  /** She is hidden. */
  paused(): boolean;
  /** Unix milliseconds. */
  now(): number;
  log(line: string): void;
}

/** Two Escape presses this close (seconds) stop her. */
const ESCAPE_TWICE_S = 1;
export class LiveStream {
  private readonly ports: LiveStreamPorts;
  private summary = collaborationState({});
  private readonly own = new OwnCapture();
  private readonly reader = new FrameReader();
  private readonly changes: FrameChanges;
  private active = false;
  private scope: CollaborationState['scope'] = 'display';
  /** The display the model chose as the large view. */
  private display: Rect | null = null;
  private pageText = false;
  private surface: PageSurface | null = null;
  private readonly layouts = new Map<string, PageFit>();
  private share: Share | null = null;
  private failed: 'connection_failed' | 'permission_denied' | 'capture_failed' | null = null;
  private helperUp = false;
  private grant: BlacklistRules | null = null;
  private frameSide: number | null = null;
  private sample: AttentionSample | null = null;
  /** agentd's live session; null while none is on. */
  private sessionId: string | null = null;
  private captureId: string | null = null;
  private captureSource: string | null = null;
  /** The capture failed under this id: agentd gives another one when it wants the next. */
  private brokenCapture: string | null = null;
  private awaitingFirstFrame = false;
  private seq = 0;
  private monitor: Promise<boolean> | null = null;
  private needsMonitor = false;
  private acknowledged: string | null = null;
  private inputToken: string | null = null;
  /** When the user's input of each kind last went to agentd while she acts. */
  private inputSent = new Map<string, number>();
  private escapeAt: { at: number; token: string } | null = null;
  private noticeVersion = 0;
  private panelPhase: string | null = null;
  /** Bumped by each read of `/live/state` and each feed `live` event, so an answer a newer state overtook is dropped. */
  private states = 0;
  private unsubscribe: (() => void) | null = null;
  /** This session's start, counters and withdrawal cause for its `collaboration ended` line. */
  private started = 0;
  private framesSent = 0;
  private inputsOwn = 0;
  private inputsTaken = 0;
  private withdrawn: string | null = null;
  private loggedEnd: string | null = null;
  constructor(ports: LiveStreamPorts) {
    this.ports = ports;
    this.changes = new FrameChanges(ports.pixels);
  }

  status(): CollaborationState { return this.summary; }

  private report(state: Record<string, unknown>, force = false) {
    const next = collaborationState(state);
    if (!force && JSON.stringify(this.summary) === JSON.stringify(next)) return;
    this.summary = next;
    this.ports.changed(next);
  }

  pageSurface(): PageSurface | null {
    return this.pageText && this.allowed() ? this.surface : null;
  }

  private layoutKey(at: PageAnchor) {
    return JSON.stringify([at.window_id, at.rect.x, at.rect.y]);
  }

  takeLayout(at: PageAnchor): PageFit | undefined {
    const key = this.layoutKey(at);
    const fit = this.layouts.get(key);
    this.layouts.delete(key);
    return fit && this.policy() && !this.ports.paused() ? fit : undefined;
  }

  /** BlacklistFile replaces its immutable rules on a user edit. A new sharing session requires fresh consent. */
  private policy(): boolean {
    if (this.failed || !this.sessionId) return false;
    if (this.ports.blacklist() === this.grant) return true;
    this.withdraw('blacklist_changed');
    return false;
  }

  private watch(on: boolean) {
    if (on === !!this.monitor) return;
    this.escapeAt = null;
    const request = (params: Record<string, unknown>) => this.ports.helper.request('input.watch', params, undefined, 'live');
    // Another watcher can keep the watch on after this stop: turn the Escape reports off first.
    if (!on) void request({ enabled: true, escape: false }).catch(() => {});
    const ready = request(on ? { enabled: true, escape: true } : { enabled: false })
      .then(r => r.ok && r.result.watching === true, () => false);
    this.monitor = on ? ready : null;
    this.acknowledged = null;
  }

  private async arm(token: string) {
    const id = this.sessionId, monitor = this.monitor;
    if (!id || !monitor || this.acknowledged === token) return;
    const ready = await monitor;
    if (this.sessionId !== id || this.inputToken !== token || monitor !== this.monitor) return;
    const panel = this.ports.panelFocused();
    if (ready && this.share && (!await this.focusSafe(panel) || panel !== this.ports.panelFocused())) {
      if (this.sessionId === id && this.inputToken === token) this.dropView();
      return;
    }
    if (this.sessionId !== id || this.inputToken !== token || monitor !== this.monitor ||
        this.acknowledged === token || !this.policy()) return;
    this.acknowledged = token;
    // Only acknowledge monitoring. No approval or operation is replayed on a feed reconnect.
    await this.input(ready ? 'armed' : 'unwatched', 'act', { token });
  }

  /** Stops sharing here and asks agentd to end. */
  withdraw(cause: string, error?: 'permission_denied' | 'capture_failed') {
    if (!this.sessionId || this.failed) return;
    this.failed = error ?? 'connection_failed';
    this.withdrawn = cause;
    this.logEnded(cause);
    this.ports.panel(null, this.scope);
    this.watch(false);
    this.stopShare(error);
    this.inputToken = null;
    this.noticeVersion++;
    this.report({ ended: this.failed });
    // A terminal capture error closes the named grant via invalidate. Other losses need an explicit end.
    if (!error) void this.input('end', 'ask');
  }

  private logEnded(cause: string) {
    if (this.loggedEnd === this.sessionId) return;
    this.loggedEnd = this.sessionId;
    this.ports.log(`collaboration ended: cause=${cause} failed=${this.failed ?? 'none'} ` +
      `seconds=${Math.floor((this.ports.now() - this.started) / 1000)} frames=${this.framesSent} ` +
      `inputs_own=${this.inputsOwn} inputs_taken=${this.inputsTaken}`);
  }

  private allowed(): boolean {
    return this.policy() && this.helperUp && !this.ports.paused() && !!this.sample && !this.sample.locked &&
      !this.sample.asleep && !this.sample.secureInput && !!this.share;
  }

  /** `panel`: whether the panel has the focus. */
  private focusSafe(panel: boolean) {
    return panel ? barFocusSafe(this.ports.helper, this.ports.ownPids()) : focusClear(this.ports.helper);
  }

  /** `t` is the front window, and may be shared. */
  private inFront(t: { pid: number; windowId: number }, page?: Tab & { title: string | null }) {
    const front = this.front(page);
    return front?.pid === t.pid && front.windowId === t.windowId;
  }

  /** agentd runs (true) or stopped (false); the stream works only while the plug-in is on too. */
  agentd(running: boolean): void {
    const active = running && this.ports.enabled();
    if (active === this.active) return;
    this.active = active;
    if (active) {
      this.unsubscribe = this.ports.feed((e) => this.feed(e), () => { void this.readState(); });
      void this.readState();
      return;
    }
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.sessionId) this.logEnded(this.withdrawn ?? 'agentd_stopped');
    this.states += 1;
    this.captureSource = this.captureId = this.sessionId = this.inputToken = this.panelPhase = null;
    this.watch(false);
    this.ports.panel(null, this.scope);
    this.stopShare();
    this.layouts.clear();
    this.report({});
    this.sample = null;
    this.sync();
  }

  /** The helper said hello (true) or went (false); one that went took its captures along. */
  helper(running: boolean): void {
    this.helperUp = running;
    if (!running) this.withdraw('helper_down');
    if (this.active) this.sync();
  }

  sampled(sample: AttentionSample): void {
    if (!this.active) return;
    const old = this.sample?.front;
    this.sample = sample;
    this.sync();
    if (old?.windowId !== sample.front?.windowId || old?.title !== sample.front?.title) this.share?.refresh();
  }

  /** Bind a potential edit to the window at dictation start, without taking a screenshot. */
  async draftTarget() {
    if (!this.policy() || !this.helperUp || !this.needsMonitor || this.ports.panelFocused()) return null;
    const front = this.sample?.front, bounds = this.sample?.frontBounds;
    // The sample tells neither the title nor the page of a window that may be private.
    const page = front && front.windowId !== null && mayBePrivate(front.bundleId, front.exe) ? await this.page(front, front.windowId) : undefined;
    if (page === null) return null;
    const target = this.front(page);
    if (!target || !bounds || target.windowId !== front?.windowId) return null;
    const id = this.sessionId, title = front.title;
    const { pid, windowId } = target;
    // Only the focused element and selection geometry. A collapsed caret needs no text or window tree.
    const result = await this.ports.helper.request('ax.focused', { pid, check_selection: true },
      AbortSignal.timeout(180)).catch(() => null);
    const box = this.sample?.frontBounds;
    if (!this.policy() || !this.helperUp || id !== this.sessionId || !this.inFront(target, page) ||
        this.ports.panelFocused() || !box || !sameBounds(box, bounds) || this.sample?.front?.title !== title) return null;
    const view = { pid, window_id: windowId, bounds };
    const focus = result?.ok ? asObject(result.result.focus) : null;
    if (!focus || focus.pid !== pid || typeof focus.element_key !== 'string' || !focus.element_key) return null;
    const field = decodeRect(focus.frame), caret = decodeRect(focus.caret);
    const offset = typeof focus.caret_offset === 'number' && Number.isSafeInteger(focus.caret_offset) &&
      focus.caret_offset >= 0 ? focus.caret_offset : null;
    if (!field || focus.selection_empty !== true || (!caret && offset === null)) return view;
    // Keep the title, element identifier and geometry out of the API and logs.
    const focus_id = createHash('sha256').update(JSON.stringify([id, page?.title ?? title, focus.element_key, field, caret, offset])).digest('hex');
    return { ...view, focus_id, ...(offset !== null && { caret_offset: offset }) };
  }

  /** The title and page of a window as it is now; null when it is gone. A browser slower than dictation can wait counts as unread. */
  private async page({ bundleId: appId, exe, pid }: AttentionWindow, windowId: number) {
    const [listed, tab] = await Promise.all([this.ports.helper.request('windows.list', { pid, include_titles: true }),
      windowTab(this.ports.helper, { appId, exe }, windowId, AbortSignal.timeout(180))]);
    const window = listed.ok && listed.result.windows.find(w => w.window_id === windowId);
    return window ? { title: window.title ?? null, ...tab } : null;
  }

  event(name: string, data: Record<string, unknown>): void {
    if (name === 'input.activity') this.activity(data);
  }

  private activity({ own, kind, key, motion, at }: Record<string, unknown>): void {
    const token = this.inputToken;
    if (!this.sessionId) return;
    // Input in this app's own windows (the helper's `own`) is not the user working in the shared app.
    if (own === true) this.inputsOwn++;
    else if (key === 'escape' && token) this.escape(at, token);
    else if (kind !== 'mouse_up' && token) {
      // The native host invalidates the snapshot. Launch and browser actions also need to yield.
      if (kind === 'move' && motion === 'nudge') return void this.input('nudge', 'act', { token });
      if (this.panelPhase === 'acting' || this.panelPhase === 'yielding') {
        // She steps aside; each later input keeps her waiting, so the token stays and each kind goes at most every 100 ms.
        const input = kind === 'key' ? 'key' : kind === 'scroll' ? 'wheel' : kind === 'mouse_down' ? 'click'
          : motion === 'drag' ? 'drag' : 'move';
        const now = this.ports.now();
        if (now - (this.inputSent.get(input) ?? -Infinity) < 100) return;
        this.inputSent.set(input, now);
        this.inputsTaken++;
        return void this.input('interrupt', 'act', { token, input });
      }
      // Stop the rest of a streamed answer even if it is still waiting on a frame or a transcription.
      this.inputToken = null;
      this.inputsTaken++;
      void this.input('interrupt', 'act', { token });
    }
  }

  /** An Escape press in another app while she acts: the second within ESCAPE_TWICE_S of the first is the bar's stop. */
  private escape(at: unknown, token: string) {
    const last = this.escapeAt;
    if (!finite(at)) return;
    if (!last || last.token !== token || at < last.at || at - last.at > ESCAPE_TWICE_S) {
      this.escapeAt = { at, token };
      return;
    }
    this.escapeAt = null;
    this.inputToken = null;
    this.ports.log('LIVE stop by escape twice');
    void this.input('interrupt', 'act', { token });
  }

  ownCaptureRecent(): boolean {
    return this.own.recent(this.ports.now());
  }

  private feed(e: { event: string; data: string }): void {
    if (e.event !== 'live' && !e.event.startsWith('live.')) return;
    const snapshot = asObject(parseJson(e.data));
    if (!snapshot) return;
    if (e.event !== 'live') {
      if (!this.sessionId || snapshot.session_id !== this.sessionId) return;
      if (e.event === 'live.notice' && this.policy()) this.notice(snapshot, false);
      const { capture_id, window_id, x, y, seq, token } = snapshot;
      if (e.event === 'live.read' && Number.isSafeInteger(seq) && typeof token === 'string') {
        void this.readEvidence(seq as number, token);
      }
      if (e.event !== 'live.layout' || !capture_id || capture_id !== this.captureId || !finite(x) || !finite(y)
        || !(window_id === null || Number.isSafeInteger(window_id))) return;
      const surface = this.pageSurface();
      if (!surface) return;
      const at: PageAnchor = { rect: { x, y }, ...(window_id !== null && { window_id: window_id as number }) };
      const fit = this.ports.measurePage(at, surface);
      if (fit) this.layouts.set(this.layoutKey(at), fit);
      return;
    }
    this.states += 1;
    this.state(snapshot);
    // A state push can overtake the reconnect read even when its companion notice fell in the gap.
    const phase = snapshot.phase;
    if (typeof phase !== 'string' || !this.policy()) return;
    if (this.waitingForHost(phase) && snapshot.wanted === true) {
      if (this.panelPhase !== phase) {
        this.busy(phase);
        void this.refreshPanel();
      }
    } else if (this.panelPhase) this.notice({ code: 'ready' }, false);
  }

  /** A request runs: pictures come faster, from now. */
  private busy(phase: string | null) {
    const was = this.panelPhase !== null;
    this.panelPhase = phase;
    if (!was && phase !== null) this.share?.refresh();
  }

  private waitingForHost(code: string) {
    return ['acting', 'yielding', 'transcribing', 'manual', 'review', ...RESPONDING_PHASES, 'responding'].includes(code);
  }

  private notice(data: Record<string, unknown>, privateCard: boolean) {
    const { code, token, hint, label, proposal } = data;
    if (typeof code !== 'string') return;
    this.noticeVersion++;
    this.busy(this.waitingForHost(code) ? code : null);
    this.changes.track(code === 'acting' || code === 'yielding' || code === 'transcribing' || code === 'review');
    const physical = code === 'acting' || code === 'yielding' || code === 'transcribing' ||
      (code === 'readingView' && data.monitor === true);
    this.inputToken = physical && typeof token === 'string' ? token : null;
    this.syncWatch();
    if (code === 'frame_timeout') {
      this.reader.reset();
      this.changes.reset();
      this.surface = null;
      this.seq++; // A late HTTP acknowledgement must not repopulate the local page sampler.
    }
    if (code === 'ready' && data.answer === true) {
      void this.refreshPanel();
      return;
    }
    if (code === 'answer' && privateCard && typeof token === 'string' && typeof label === 'string') {
      this.ports.notice('answer', { token, label });
      return;
    }
    if (code === 'transcribing') return; // Guard physical takeover without implying permission to act.
    if (typeof token === 'string' && (this.inputToken || (this.waitingForHost(code) &&
        !['review', 'manual'].includes(code)))) {
      if (code === 'acting') void this.arm(token);
      this.ports.notice(code, { token, label: typeof hint === 'string' ? hint : typeof label === 'string' ? label : '' });
      if (data.private === true) void this.refreshPanel();
    } else if (code !== 'review' && code !== 'manual') this.ports.notice(code);
    else if (!privateCard) void this.refreshPanel();
    else if (typeof token === 'string' && typeof label === 'string') {
      this.ports.notice(code, { token, label, ...(typeof proposal === 'string' && { proposal }) });
    }
  }

  private async readEvidence(seq: number, token: string) {
    const id = this.sessionId;
    const safe = () => this.sessionId === id && this.allowed() && this.ports.allowText();
    if (safe()) {
      const share = this.share, clear = await focusClear(this.ports.helper);
      if (share !== this.share) return;
      if (!clear) return this.dropView();
    }
    const started = performance.now();
    const lines = await this.reader.read(this.ports.helper, seq, token, safe);
    if (this.sessionId === id && this.policy()) {
      this.ports.log('LIVE local text ms=' + Math.round(performance.now() - started) +
        ' result=' + (lines === null ? 'retired' : lines.length ? 'available' : 'empty'));
    }
    if (lines && this.sessionId === id) await this.input('evidence', 'auto', { seq, token, lines });
  }

  private async readState(): Promise<void> {
    const states = ++this.states;
    const pending = this.panelPhase;
    const version = this.noticeVersion;
    const r = await this.call('GET', '/live/state');
    if (!this.active || states !== this.states) return;
    if (r.status !== 200 || r.body === null) {
      this.withdraw('state_read_failed');
      return;
    }
    this.state(r.body);
    if (version !== this.noticeVersion || !this.sessionId) return;
    if (this.failed) {
      // If the shutdown request was lost, only end the same grant. Never re-open its sources.
      void this.input('end', 'ask');
    } else if (r.body.panel_pending === true && r.body.wanted === true) {
      if (typeof r.body.phase === 'string') this.busy(r.body.phase);
      void this.refreshPanel();
    } else if (r.body.panel_answer === true && r.body.wanted === true) {
      void this.refreshPanel();
    } else if (pending) this.notice({ code: 'ready' }, false);
  }

  private async refreshPanel() {
    const id = this.sessionId, version = ++this.noticeVersion;
    if (!id || !this.policy()) return;
    const r = await this.input('panel', 'ask');
    if (this.sessionId !== id || version !== this.noticeVersion || !this.policy()) return;
    if (r.status !== 200 || !r.body) return this.withdraw('panel_read_failed');
    this.notice(r.body, true);
  }

  private state(s: Record<string, unknown>): void {
    const id = s.on === true && typeof s.session_id === 'string' ? s.session_id : null;
    const replaced = this.sessionId !== id, on = id !== null, was = this.sessionId !== null;
    this.awaitingFirstFrame = s.phase === 'readingView' && !s.receiving;
    const capture = id && s.wanted === true && typeof s.capture_id === 'string' && s.capture_id ? s.capture_id : null;
    if (this.captureId !== capture) {
      // A response or cancellation closes the local track. Do not invalidate a newer request.
      this.captureId = null;
      this.stopShare();
      if (capture) this.layouts.clear();
      this.captureId = capture;
      this.captureSource = capture && typeof s.capture_source === 'string' ? s.capture_source : null;
    }
    if (s.scope === 'display' || s.scope === 'window') this.scope = s.scope;
    const display = decodeRect(s.display), turned = JSON.stringify(display) !== JSON.stringify(this.display);
    this.display = display;
    if (replaced || !s.wanted) this.layouts.clear();
    if (replaced) {
      if (this.sessionId) this.logEnded(this.withdrawn ?? (id ? 'replaced' : 'agentd_ended'));
      this.started = this.ports.now();
      this.loggedEnd = null;
      this.framesSent = this.inputsOwn = this.inputsTaken = 0;
      this.withdrawn = null;
      this.watch(false);
      this.needsMonitor = !!id && s.watch_input === true;
      this.reader.reset();
      this.changes.reset();
      this.changes.track(false);
      this.stopShare();
      this.failed = null;
      this.surface = null;
      this.pageText = s.page_text === true;
      this.sessionId = id;
      this.panelPhase = null;
      this.grant = id ? this.ports.blacklist() : null;
      this.inputToken = null;
      // Release the grant normally. Only the visible entry survives a lost connection.
      const standby = !id && ['connection_failed', 'connection_lost', 'response_failed', 'provider_error'].includes(s.ended as string);
      this.ports.panel(id, this.scope, standby);
    }
    if (typeof s.frame_side === 'number') this.frameSide = s.frame_side;
    if (on !== was) {
      this.ports.log(on ? 'LIVE session on' : `LIVE session off ended=${typeof s.ended === 'string' ? s.ended : 'none'}`);
    }
    this.sync();
    if (turned) this.share?.refresh();
    if (!this.failed || !on) this.report(s, replaced);
  }

  /** What was seen no longer stands. Overtakes an outstanding frame POST: agentd rejects frames below this sequence. */
  private dropView(error?: string) {
    if (this.captureId) this.layouts.clear();
    this.reader.reset();
    this.changes.reset();
    this.surface = null;
    if (this.sessionId && this.captureId) {
      void this.call('POST', '/live/invalidate', { session_id: this.sessionId, capture_id: this.captureId, seq: ++this.seq, ...(error && { error }) });
    }
  }

  private stopShare(error?: string) {
    if (!this.share) return;
    this.share.stop();
    this.share = null;
    this.own.note(-1, this.ports.now());
    this.ports.log('LIVE share off');
    this.dropView(error);
  }

  private startShare(frames: Pick<FrameHub, 'share'>) {
    const capture = this.captureId!;
    // The system shows our capture as recording from its start.
    this.own.note(1, this.ports.now());
    this.ports.log('LIVE share on scope=' + (this.captureSource === null ? this.scope : 'lookup'));
    this.share = frames.share({ side: this.frameSide ?? 2560, only: this.only(capture), chosen: () => this.display,
      busy: () => this.panelPhase !== null },
    async frame => { if (capture === this.captureId) await this.send(frame); }, reason => {
      if (capture === this.captureId) this.lost(reason);
    });
  }

  /** The front window alone in the window scope; a reviewed lookup shows its app or site and nothing else, whatever the scope. */
  private only(capture: string): OnlyWindow | null {
    const source = this.captureSource;
    if (source === null) return this.scope === 'window' ? () => true : null;
    return ({ bundleId, urlHost }) => [bundleId && 'app:' + bundleId.toLowerCase(), urlHost && 'host:' + urlHost.toLowerCase()]
      .some(key => key && createHash('sha256').update(capture + key).digest('hex') === source);
  }

  private lost(reason: string) {
    if (reason === 'view_changed' || reason === 'paused') return this.dropView();
    if (reason === 'permission_denied') return this.withdraw('permission_denied', reason);
    if (reason.startsWith('blocked:')) {
      this.ports.log('LIVE not_shared reason=' + reason.slice('blocked:'.length));
      // The one asking now need not wait out the first picture's time limit.
      return this.dropView(this.awaitingFirstFrame && !this.ports.panelFocused() ? 'blocked' : undefined);
    }
    if (this.panelPhase !== null) return this.withdraw('capture_failed', 'capture_failed');
    this.brokenCapture = this.captureId;
    this.stopShare('capture_failed');
  }

  private async send({ picture, screens, target, gap, chosen }: DesktopFrame) {
    const id = this.sessionId, capture = this.captureId;
    const current = () => this.sessionId === id && this.captureId === capture;
    if (!this.allowed() || (this.ports.panelFocused() &&
        (!await barFocusSafe(this.ports.helper, this.ports.ownPids()) || !current() || !this.allowed() || !this.ports.panelFocused()))) return;
    const seq = ++this.seq;
    const regions = this.changes.offer(seq, picture, gap);
    this.reader.offer(seq, picture);
    this.framesSent++;
    const r = await this.call('POST', '/live/frame', {
      session_id: id, capture_id: capture, seq, jpeg_base64: picture.data, ...regions,
      width: picture.width, height: picture.height, captured_at: picture.at / 1000, ...(chosen && { chosen }),
      screens, views: picture.views, focus: target?.bounds ?? null, pid: target?.pid ?? 0, window_id: target?.windowId ?? 0,
    });
    if (this.seq !== seq || !current() || r.body?.reason === 'stale_capture') return;
    if (r.status !== 200 || r.body?.taken !== true) {
      this.withdraw('frame_refused');
      return;
    }
    if (this.pageText && this.seq === seq && this.allowed()) this.surface = { picture, screens, target };
  }

  private syncWatch() {
    this.watch(!!this.sessionId && this.helperUp && this.needsMonitor && !!this.inputToken);
  }

  private sync(): void {
    if (this.sessionId && !this.policy()) return;
    this.syncWatch();
    if (!this.captureId) return this.stopShare();
    const s = this.sample;
    if (!s || this.failed || !this.helperUp || s.locked || s.asleep || s.secureInput || this.ports.paused()) {
      // Don't wait out the time limit of the first picture on a known privacy refusal.
      if (s?.secureInput && this.awaitingFirstFrame && !this.share && !this.ports.panelFocused()) {
        this.awaitingFirstFrame = false;
        this.dropView('blocked');
      }
      this.stopShare();
    } else if (!this.share && this.ports.frames && this.brokenCapture !== this.captureId) this.startShare(this.ports.frames);
  }

  /** The front window when readGate lets it be shared; `page` is what was read of it since the sample. */
  private front(page?: Tab & { title: string | null }): { pid: number; windowId: number } | null {
    const s = this.sample, front = s?.front ?? null;
    if (s === null) return null;
    const refusal = front === null || front.pid === null || front.windowId === null ? 'no_window'
      : readGate({ window: page ? { ...front, title: page.title, urlHost: page.host } : front,
        incognito: page ? page.incognito : s.frontIncognito, secureInput: s.secureInput }, { purpose: 'live',
        rules: this.ports.blacklist(), ownPids: this.ports.ownPids(), screenOff: s.locked || s.asleep, paused: this.ports.paused(),
        // A picture has no text to redact.
        redact: false }).refusal;
    return refusal === null ? { pid: front!.pid!, windowId: front!.windowId! } : null;
  }

  private input(phase: string, mode: string, fields: Record<string, unknown> = {}): Promise<AgentdReply> {
    return this.call('POST', '/live/input', { session_id: this.sessionId, phase, mode, ...fields });
  }

  private async call(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<AgentdReply> {
    try {
      return await this.ports.agentd.json(method, path, body);
    } catch {
      return { status: 0, body: null };
    }
  }
}
