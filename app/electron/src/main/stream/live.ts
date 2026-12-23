// User-initiated collaboration only. Full desktop uses the shared media reader; a user explicitly
// sharing a single front window uses the helper's isolated per-window stream.
import { createHash } from 'node:crypto';
import { collaborationState, type CollaborationState } from './summary.ts';
import { FrameReader } from './frame-reader.ts';
import { sameBounds, WindowNotes, type WindowImage } from './window-notes.ts';
import { FrameChanges, type DecodePixels } from './changes.ts';
import type { PageAnchor, PageFit, PageSurface } from './page-surface.ts';
import { barFocusSafe, focusClear, type FrameHub, type DesktopFrame } from './frames.ts';
import { type AttentionSample, type BlacklistRules, browserState, decodeRect, mayBePrivate, type Rect } from '../../common/attention.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { type PanelRequest, RESPONDING_PHASES } from '../../common/capture.ts';
import { captureBlockReason, readGate } from '../../common/capture-rules.ts';
import type { HelperPort } from '../../common/push-to-talk.ts';
import { type AgentdReply, OwnCapture } from '../../common/screen-context.ts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';

export interface LiveStreamPorts {
  changed(state: CollaborationState): void;
  pixels: DecodePixels;
  measurePage(at: PageAnchor, surface: PageSurface): PageFit | undefined;
  windowScreen(bounds: Rect): string | null;
  frames?: Pick<FrameHub, 'share' | 'windowVideo'>;
  panel(id: string | null, desktop: boolean, standby?: boolean): void;
  panelFocused(): boolean;
  allowText(): boolean;
  notice(code: string, request?: PanelRequest): void;
  helper: HelperPort;
  agentd: Pick<AgentdApi, 'json'>;
  /** Subscribes to agentd's `/feed` events and to its reloads after a gap or reset; returns the unsubscribe. */
  feed(onEvent: (e: { event: string; data: string }) => void, onReload: () => void): () => void;
  /** Whether agentd runs with the screen_live plug-in on. */
  enabled(): boolean;
  /** `<agentd_state_dir>/blacklist.json`'s rules now. */
  blacklist(): BlacklistRules;
  /** This shell's processes (main and helper), never streamed. */
  ownPids(): readonly number[];
  /** agentd's screen intake is paused, or not yet confirmed on. */
  paused(): boolean;
  /** Unix milliseconds. */
  now(): number;
  log(line: string): void;
}

/** Two Escape presses this close (seconds) stop her. */
const ESCAPE_TWICE_S = 0.4;

interface Frame { windowId: number; width: number; height: number; bounds: Rect; capturedAt: number; changeRatio: number; data: string }

/** A `stream.frame` event's data, or null when a field is missing or of another type. */
function streamFrame(data: Record<string, unknown>, video: boolean): Frame | null {
  const payload = video ? data.avc : data.jpeg;
  const bounds = decodeRect(data.bounds);
  const { window_id: windowId, width, height, captured_at: capturedAt, change_ratio: changeRatio } = data;
  if (bounds === null || typeof windowId !== 'number' || typeof width !== 'number' || typeof height !== 'number'
    || typeof capturedAt !== 'number' || typeof changeRatio !== 'number' || typeof payload !== 'string' || !payload) return null;
  return { windowId, width, height, bounds, capturedAt, changeRatio, data: payload };
}

/** The window streamed; `stopped` once its start failed or it ended, which leaves it the target until the front window
 *  changes. */
type PendingFrame = Frame & { received: number; nativeMs?: number; gap: boolean };

interface Target { pid: number; windowId: number; stopped: boolean; moving?: boolean; framed?: boolean }

export class LiveStream {
  private readonly ports: LiveStreamPorts;
  private summary = collaborationState({});

  status(): CollaborationState { return this.summary; }

  private report(state: Record<string, unknown>, force = false) {
    const next = collaborationState(state);
    if (!force && JSON.stringify(this.summary) === JSON.stringify(next)) return;
    this.summary = next;
    this.ports.changed(next);
  }
  private readonly own = new OwnCapture();
  private readonly reader = new FrameReader();
  private readonly changes: FrameChanges;
  private readonly notes: WindowNotes;
  private windowImage: WindowImage | null = null;
  /** agentd runs with the plug-in on. */
  private active = false;
  /** agentd's live session is on. */
  private on = false;
  private desktop = false;
  /** The desktop track holds only the display under the pointer. */
  private oneDisplay = false;
  private pageText = false;
  private surface: PageSurface | null = null;
  private readonly layouts = new Map<string, PageFit>();
  private fps = 30;
  private video = false;
  private decoder: ReturnType<FrameHub['windowVideo']> | null = null;
  private release: (() => void) | null = null;
  private failed: 'connection_failed' | 'permission_denied' | 'capture_failed' | null = null;
  private windowGap = false;
  private helperUp = false;
  private grant: BlacklistRules | null = null;
  private frameSide: number | null = null;
  private sample: AttentionSample | null = null;
  private target: Target | null = null;
  /** Bumped whenever the stream is started, stopped or lost, so an older start's answer is dropped. */
  private generation = 0;
  /** The target's stream may be started once more after a `stream.ended`. */
  private retryLeft = false;
  private latest: PendingFrame | null = null;
  private sending = false;
  private sessionId: string | null = null;
  private captureId: string | null = null;
  private captureSource: string | null = null;
  private awaitingFirstFrame = false;
  private seq = 0;
  private monitor: Promise<boolean> | null = null;
  private needsMonitor = false;
  private acknowledged: string | null = null;
  private inputToken: string | null = null;
  /** When the user's input of each kind last went to agentd while she acts. */
  private inputSent = new Map<string, number>();
  /** The last Escape press elsewhere while she acts: the helper's time in seconds and the turn it fell in. */
  private escapeAt: { at: number; token: string } | null = null;
  private practiceToken: string | null = null;
  private noticeVersion = 0;
  private panelPhase: string | null = null;
  private owning = false;
  /** Bumped by each read of `/live/state` and each feed `live` event, so an answer a newer state overtook is dropped. */
  private states = 0;
  private unsubscribe: (() => void) | null = null;
  private loggedRefusal: string | null = null;
  /** This session's start, counters and withdrawal cause for its `collaboration ended` line. */
  private started = 0;
  private framesSent = 0;
  private inputsOwn = 0;
  private inputsTaken = 0;
  private withdrawn: string | null = null;
  /** The session whose `collaboration ended` line is logged. */
  private loggedEnd: string | null = null;
  constructor(ports: LiveStreamPorts) {
    this.ports = ports;
    this.changes = new FrameChanges(ports.pixels);
    this.notes = new WindowNotes(ports);
  }

  /** Only a previously filtered frame, available locally while the same sharing grant is active. */
  pageSurface(): PageSurface | null {
    return this.active && this.on && this.pageText && this.allowed() ? this.surface : null;
  }

  private layoutKey(at: PageAnchor) {
    return JSON.stringify([at.window_id, at.rect.x, at.rect.y]);
  }

  /** Used by the first paint of a note. Later paints reuse the annotation's own typography. */
  takeLayout(at: PageAnchor): PageFit | undefined {
    const key = this.layoutKey(at);
    const fit = this.layouts.get(key);
    this.layouts.delete(key);
    return fit && this.policy() && !this.ports.paused() ? fit : undefined;
  }

  /** BlacklistFile replaces its immutable rules on a user edit. A new sharing session requires fresh consent. */
  private policy(): boolean {
    if (!this.active || !this.on || this.failed || !this.sessionId) return false;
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
    if (ready && (this.target || this.release) && (this.ports.panelFocused()
      ? !await barFocusSafe(this.ports.helper, this.ports.ownPids()) || !this.ports.panelFocused()
      : !await focusClear(this.ports.helper) || this.ports.panelFocused())) {
      if (this.sessionId === id && this.inputToken === token) {
        if (this.desktop) this.invalidateDesktop();
        else this.stopStream();
      }
      return;
    }
    if (this.sessionId !== id || this.inputToken !== token || monitor !== this.monitor ||
        this.acknowledged === token || !this.policy()) return;
    this.acknowledged = token;
    // Only acknowledge monitoring. No approval or operation is replayed on a feed reconnect.
    await this.call('POST', '/live/input', { session_id: id, phase: ready ? 'armed' : 'unwatched', mode: 'act', token });
  }

  private withdraw(cause: string, error?: 'permission_denied' | 'capture_failed') {
    if (!this.on || !this.sessionId || this.failed) return;
    this.failed = error ?? 'connection_failed';
    this.withdrawn = cause;
    this.logEnded(cause);
    this.ports.panel(null, false);
    this.watch(false);
    this.stopDesktop(error);
    if (this.target) this.stopStream(error);
    this.inputToken = this.practiceToken = null;
    this.noticeVersion++;
    this.report({ ended: this.failed });
    // A terminal capture error closes the named grant via invalidate. Other losses need an explicit end.
    if (!error) void this.call('POST', '/live/input', { session_id: this.sessionId, phase: 'end', mode: 'ask' });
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
      !this.sample.asleep && !this.sample.secureInput && (this.desktop ? !!this.release : !!this.front());
  }

  private async safeWindow(target: Target) {
    const front = this.sample?.front;
    const browser = front && mayBePrivate(front.bundleId);
    const panel = this.ports.panelFocused();
    const [clear, tab] = await Promise.all([panel ? barFocusSafe(this.ports.helper, this.ports.ownPids()) : focusClear(this.ports.helper), browser
      ? this.ports.helper.request('browser.front_tab', { app_id: front.bundleId }).catch(() => null) : null]);
    if (target !== this.target || target.stopped || !this.policy()) return false;
    const current = this.front(), page = browser && browserState(front.bundleId, tab, target.windowId);
    // A focus check answers only for the panel focus it was taken under. The sample of a browser is frozen while the
    // panel has the focus, so a page change on the same host could not be seen: no frame of a browser then.
    if (panel !== this.ports.panelFocused() || (panel && (!clear || browser))) {
      this.windowGap = true;
      return false;
    }
    if (!clear || current?.pid !== target.pid || current.windowId !== target.windowId ||
        (page && (page.incognito !== false || page.host !== front?.urlHost))) {
      this.stopStream();
      return false;
    }
    return true;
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
    this.on = false;
    this.watch(false);
    this.ports.panel(null, false);
    this.stopDesktop();
    this.layouts.clear();
    this.captureSource = this.captureId = this.sessionId = this.inputToken = this.practiceToken = this.panelPhase = null;
    this.report({});
    this.sample = null;
    this.sync();
  }

  /** Window-local marks cannot follow the system window list ahead of frame revalidation. */
  mayPlace(id: number, pid: number, bounds: Rect): boolean {
    if (!this.active || !this.on || this.desktop || this.target?.windowId !== id) return true;
    const w = this.windowImage;
    return !!w && w.pid === pid && sameBounds(w.bounds, bounds) && !this.target.moving;
  }

  /** The helper said hello (true) or went (false); a new helper runs no stream, and one that went took its stream along. */
  helper(running: boolean): void {
    this.helperUp = running;
    if (!running) this.withdraw('helper_down');
    this.forget();
    if (this.active) this.sync();
  }

  /** Each AttentionSampler sample (`onSample`). */
  sampled(sample: AttentionSample): void {
    if (!this.active) return;
    const old = this.sample?.front;
    const typing = !this.desktop && this.ports.panelFocused() && this.sample?.front && this.target;
    this.sample = typing ? { ...sample, front: this.sample!.front, frontIncognito: this.sample!.frontIncognito } : sample;
    const front = this.sample.front;
    const view = this.windowImage, box = this.sample.frontBounds;
    if (!typing && view && box && this.target && !this.target.moving && !this.target.stopped &&
        this.target.pid === front?.pid && this.target.windowId === front.windowId && !sameBounds(view.bounds, box) &&
        this.front() && this.policy()) {
      // A motionless document need not trigger a native pixel-change callback. Ask for a first frame
      // at the new position. All input and OCR grants are revoked before starting it.
      const follow = !this.sending && !this.inputToken && !this.practiceToken && this.notes.has(view) &&
        view.bounds.width === box.width && view.bounds.height === box.height && !mayBePrivate(front.bundleId);
      void this.startStream({ pid: view.pid, windowId: view.windowId }, follow);
      return;
    }
    if (!this.desktop && this.target && old && front && front.pid === old.pid && front.windowId === old.windowId &&
        mayBePrivate(front.bundleId) && (front.urlHost !== old.urlHost || front.title !== old.title)) {
      // A navigation can replace all visible content without changing the native window identity.
      this.stopStream();
    }
    this.sync();
  }

  /** Bind a potential edit to the window at dictation start, without taking a screenshot. */
  async draftTarget() {
    if (!this.policy() || !this.helperUp || !this.needsMonitor || this.ports.panelFocused()) return null;
    const target = this.front(), bounds = this.sample?.frontBounds;
    if (!target || !bounds || mayBePrivate(this.sample?.front?.bundleId)) return null;
    const id = this.sessionId, title = this.sample?.front?.title;
    const { pid, windowId } = target;
    // Only the focused element and selection geometry. A collapsed caret needs no text or window tree.
    const result = await this.ports.helper.request('ax.focused', { pid, check_selection: true },
      AbortSignal.timeout(180)).catch(() => null);
    const current = this.front(), box = this.sample?.frontBounds;
    if (!this.policy() || !this.helperUp || id !== this.sessionId || current?.pid !== pid || current.windowId !== windowId ||
        this.ports.panelFocused() || !box || !sameBounds(box, bounds) || this.sample?.front?.title !== title) return null;
    const view = { pid, window_id: windowId, bounds };
    const focus = result?.ok ? asObject(result.result.focus) : null;
    if (!focus || focus.pid !== pid || typeof focus.element_key !== 'string' || !focus.element_key) return null;
    const field = decodeRect(focus.frame), caret = decodeRect(focus.caret);
    const offset = typeof focus.caret_offset === 'number' && Number.isSafeInteger(focus.caret_offset) &&
      focus.caret_offset >= 0 ? focus.caret_offset : null;
    if (!field || focus.selection_empty !== true || (!caret && offset === null)) return view;
    // Keep the title, element identifier and geometry out of the API and logs.
    const focus_id = createHash('sha256').update(JSON.stringify([id, title, focus.element_key, field, caret, offset])).digest('hex');
    return { ...view, focus_id, ...(offset !== null && { caret_offset: offset }) };
  }

  /** A helper event; `stream.frame` and `stream.ended` are read. */
  event(name: string, data: Record<string, unknown>): void {
    // Input in this app's own windows (the helper's `own`) is not the user working in the shared app.
    if (name === 'input.activity' && data.own === true) {
      if (this.sessionId) this.inputsOwn++;
      return;
    }
    if (name === 'input.activity' && data.key === 'escape' && this.inputToken && this.active && this.sessionId) {
      this.escape(data.at);
      return;
    }
    if (name === 'input.activity' && this.practiceToken && this.active && this.sessionId &&
        (data.kind === 'mouse_up' || data.kind === 'key') && !this.ports.panelFocused()) {
      const token = this.practiceToken;
      this.practiceToken = null;
      // Local readback only. Do not forward a position, key or key state to a provider.
      void this.call('POST', '/live/input', { session_id: this.sessionId, phase: 'practice', mode: 'guide', token });
    } else if (name === 'input.activity' && data.kind !== 'mouse_up' && this.inputToken && this.active && this.sessionId) {
      if (data.kind === 'move' && data.motion === 'nudge') {
        // The native host invalidates the snapshot. Launch and browser actions also need to yield.
        void this.call('POST', '/live/input', { session_id: this.sessionId, phase: 'nudge', mode: 'act', token: this.inputToken });
        return;
      }
      const token = this.inputToken;
      if (this.panelPhase === 'acting' || this.panelPhase === 'yielding') {
        // She steps aside; each later input keeps her waiting, so the token stays and each kind goes at most every 100 ms.
        const input = data.kind === 'key' ? 'key' : data.kind === 'scroll' ? 'wheel' : data.kind === 'mouse_down' ? 'click'
          : data.motion === 'drag' ? 'drag' : 'move';
        const now = this.ports.now();
        if (now - (this.inputSent.get(input) ?? -Infinity) < 100) return;
        this.inputSent.set(input, now);
        this.inputsTaken++;
        void this.call('POST', '/live/input', { session_id: this.sessionId, phase: 'interrupt', mode: 'act', token, input });
        return;
      }
      // Stop the rest of a streamed answer even if it is still waiting on a frame or a transcription.
      this.inputToken = null;
      this.inputsTaken++;
      void this.call('POST', '/live/input', { session_id: this.sessionId, phase: 'interrupt', mode: 'act', token });
    } else if (name === (this.video ? 'stream.video' : 'stream.frame')) this.frame(data);
    else if (name === 'stream.ended') this.ended(data);
  }

  /** An Escape press in another app while she acts: the second within ESCAPE_TWICE_S of the first is the bar's stop. */
  private escape(at: unknown) {
    const token = this.inputToken!, last = this.escapeAt;
    if (typeof at !== 'number' || !Number.isFinite(at)) return;
    if (!last || last.token !== token || at < last.at || at - last.at > ESCAPE_TWICE_S) {
      this.escapeAt = { at, token };
      return;
    }
    this.escapeAt = null;
    this.inputToken = null;
    this.ports.log('LIVE stop by escape twice');
    void this.call('POST', '/live/input', { session_id: this.sessionId, phase: 'interrupt', mode: 'act', token });
  }

  /** For the attention sampler's `ownCaptureRecent`: our stream runs or just ended. */
  ownCaptureRecent(): boolean {
    return this.own.recent(this.ports.now());
  }

  private feed(e: { event: string; data: string }): void {
    if (e.event === 'annotations' && this.windowImage && !this.desktop) {
      try {
        const list = JSON.parse(e.data).annotations;
        const shown = Array.isArray(list) && list.some(a => a.window_id === this.windowImage?.windowId &&
          ['note', 'label', 'sketch', 'hand'].includes(a.kind));
        if (!this.target?.moving) this.notes.seen(shown && this.allowed() ? this.windowImage : null);
      } catch { this.notes.seen(null); }
      return;
    }
    if (e.event === 'live.layout') {
      try {
        const { session_id, capture_id, window_id, x, y } = JSON.parse(e.data);
        if (!capture_id || session_id !== this.sessionId || capture_id !== this.captureId ||
            !Number.isFinite(x) || !Number.isFinite(y) || !(window_id === null || Number.isSafeInteger(window_id))) return;
        const surface = this.pageSurface();
        if (!surface) return;
        const at: PageAnchor = { rect: { x, y }, ...(window_id !== null && { window_id }) };
        const fit = this.ports.measurePage(at, surface);
        if (fit) this.layouts.set(this.layoutKey(at), fit);
      } catch { /* An unusable patch cannot change the requested layout. */ }
      return;
    }
    if (e.event === 'live.read') {
      try {
        const { session_id, seq, token, measure } = JSON.parse(e.data);
        if (session_id && this.sessionId === session_id && Number.isSafeInteger(seq) && typeof token === 'string') {
          if (measure === undefined || measure === 'bars') void this.readEvidence(session_id, seq, token, measure);
        }
      } catch { /* No valid frame identity. */ }
      return;
    }
    if (e.event === 'live.notice') {
      try {
        const data = JSON.parse(e.data);
        if (data.session_id === this.sessionId && this.policy()) this.notice(data, false);
      } catch { /* A bad notice is not a change of scope. */ }
      return;
    }
    if (e.event !== 'live') return;
    this.states += 1;
    let state: unknown;
    try {
      state = JSON.parse(e.data);
    } catch {
      return;
    }
    if (typeof state !== 'object' || state === null) return;
    const snapshot = state as Record<string, unknown>;
    this.state(snapshot);
    // A state push can overtake the reconnect read even when its companion notice fell in the gap.
    const phase = snapshot.phase;
    if (typeof phase !== 'string' || !this.policy()) return;
    if (this.waitingForHost(phase) && snapshot.wanted === true) {
      if (this.panelPhase !== phase) {
        this.panelPhase = phase;
        void this.refreshPanel();
      }
    } else if (this.panelPhase) this.notice({ code: 'ready' }, false);
  }

  private waitingForHost(code: string) {
    return ['acting', 'yielding', 'transcribing', 'practice', 'manual', 'review', ...RESPONDING_PHASES, 'responding'].includes(code);
  }

  private notice(data: Record<string, unknown>, privateCard: boolean) {
    const { code, token, hint, label, proposal } = data;
    if (typeof code !== 'string') return;
    this.noticeVersion++;
    this.panelPhase = this.waitingForHost(code) ? code : null;
    this.changes.track(code === 'acting' || code === 'yielding' || code === 'transcribing' || code === 'review');
    const physical = code === 'acting' || code === 'yielding' || code === 'transcribing' ||
      (code === 'readingView' && data.monitor === true);
    this.inputToken = physical && typeof token === 'string' ? token : null;
    this.practiceToken = code === 'practice' && typeof token === 'string' ? token : null;
    this.syncWatch();
    if (code === 'frame_timeout') {
      this.reader.reset();
      this.changes.reset();
      this.windowImage = null;
      this.notes.seen(null);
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
        !['review', 'manual', 'practice'].includes(code)))) {
      if (code === 'acting') void this.arm(token);
      this.ports.notice(code, { token, label: typeof hint === 'string' ? hint : '' });
    } else if (code !== 'review' && code !== 'manual') this.ports.notice(code);
    else if (!privateCard) void this.refreshPanel();
    else if (typeof token === 'string' && typeof label === 'string') {
      this.ports.notice(code, { token, label, ...(typeof proposal === 'string' && { proposal }) });
    }
  }

  private async readEvidence(id: string, seq: number, token: string, measure?: 'bars') {
    const safe = () => this.sessionId === id && this.allowed() && this.ports.allowText();
    if (safe()) {
      if (this.desktop) {
        const release = this.release;
        if (!await focusClear(this.ports.helper)) {
          if (release === this.release) this.stopDesktop();
          return;
        }
        if (release !== this.release) return;
      } else if (!this.target || !await this.safeWindow(this.target)) return;
    }
    if (measure === 'bars') {
      const bars = this.reader.bars(this.ports.pixels, seq, token, safe);
      if (bars && this.sessionId === id && this.on) {
        await this.call('POST', '/live/input', { session_id: id, phase: 'bars', mode: 'auto', seq, token, bars });
      }
      return;
    }
    const started = performance.now();
    const lines = await this.reader.read(this.ports.helper, seq, token, safe);
    if (this.active && this.sessionId === id && this.policy()) {
      this.ports.log('LIVE local text ms=' + Math.round(performance.now() - started) +
        ' result=' + (lines === null ? 'retired' : lines.length ? 'available' : 'empty'));
    }
    if (lines && this.sessionId === id && this.on) {
      await this.call('POST', '/live/input', { session_id: id, phase: 'evidence', mode: 'auto', seq, token, lines });
    }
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
      void this.call('POST', '/live/input', { session_id: this.sessionId, phase: 'end', mode: 'ask' });
    } else if (r.body.panel_pending === true && r.body.wanted === true) {
      if (typeof r.body.phase === 'string') this.panelPhase = r.body.phase;
      void this.refreshPanel();
    } else if (r.body.panel_answer === true && r.body.wanted === true) {
      void this.refreshPanel();
    } else if (pending) this.notice({ code: 'ready' }, false);
  }

  private async refreshPanel() {
    const id = this.sessionId, version = ++this.noticeVersion;
    if (!id || !this.policy()) return;
    const r = await this.call('POST', '/live/input', { session_id: id, phase: 'panel', mode: 'ask' });
    if (this.sessionId !== id || version !== this.noticeVersion || !this.policy()) return;
    if (r.status !== 200 || !r.body) return this.withdraw('panel_read_failed');
    this.notice(r.body, true);
  }

  /** `/live/state`'s answer or a feed `live` event's data. */
  private state(s: Record<string, unknown>): void {
    const id = s.on === true && typeof s.session_id === 'string' ? s.session_id : null;
    const replaced = this.sessionId !== id;
    this.awaitingFirstFrame = s.phase === 'readingView' && !s.receiving;
    const capture = id && s.wanted === true && typeof s.capture_id === 'string' && s.capture_id ? s.capture_id : null;
    if (this.captureId !== capture) {
      // A response or cancellation closes the local track. Do not invalidate a newer request.
      this.captureId = null;
      if (this.target) this.stopStream();
      this.stopDesktop();
      if (capture) this.layouts.clear();
      this.captureId = capture;
      this.captureSource = capture && typeof s.capture_source === 'string' ? s.capture_source : null;
    }
    // A reviewed lookup is always one isolated window, even under an all-display grant.
    this.desktop = (s.scope === 'desktop' || s.scope === 'display') && this.captureSource === null;
    this.oneDisplay = s.scope === 'display';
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
      if (this.target !== null) this.stopStream();
      this.stopDesktop();
      this.failed = null;
      this.surface = null;
      this.pageText = s.page_text === true;
      this.sessionId = id;
      this.panelPhase = null;
      this.grant = id ? this.ports.blacklist() : null;
      this.inputToken = this.practiceToken = null;
      this.fps = s.fps === 60 ? 60 : 30;
      this.video = s.video === true;
      // Release the grant normally. Only the visible entry survives a lost connection.
      const standby = !id && (s.ended === 'connection_failed' || s.ended === 'connection_lost');
      this.ports.panel(id, s.scope === 'desktop' || s.scope === 'display', standby);
    }
    const on = id !== null;
    if (typeof s.frame_side === 'number') this.frameSide = s.frame_side;
    if (on !== this.on) {
      this.on = on;
      this.loggedRefusal = null;
      this.ports.log(on ? 'LIVE session on' : `LIVE session off ended=${typeof s.ended === 'string' ? s.ended : 'none'}`);
    }
    this.sync();
    if (!this.failed || !on) this.report(s, replaced);
  }

  /** The bar's end did not reach agentd: stop sharing here and ask agentd to end once more. */
  panelEndFailed() {
    this.withdraw('panel_end_failed');
  }

  /** Never extend consent to a monitor connected after the user began sharing. */
  layoutChanged() {
    this.withdraw('display_layout_changed');
  }

  private invalidateDesktop(error?: string) {
    if (this.captureId) this.layouts.clear();
    this.reader.reset();
    this.changes.reset();
    this.surface = null;
    if (!this.active || !this.sessionId || !this.captureId) return;
    void this.call('POST', '/live/invalidate', { session_id: this.sessionId, capture_id: this.captureId, seq: ++this.seq, ...(error && { error }) });
  }

  private stopDesktop(error?: string) {
    if (!this.release) return;
    this.release();
    this.release = null;
    this.holdCapture(false);
    this.invalidateDesktop(error);
  }

  private async desktopFrame({ picture, captureMs, screens, bounds, target, left, gap }: DesktopFrame) {
    const id = this.sessionId, capture = this.captureId;
    const current = () => this.sessionId === id && this.captureId === capture;
    if (!this.allowed() || (this.ports.panelFocused() &&
        (!await barFocusSafe(this.ports.helper, this.ports.ownPids()) || !current() || !this.allowed() || !this.ports.panelFocused()))) return;
    const seq = ++this.seq;
    const compared = performance.now();
    const regions = this.changes.offer(seq, picture, gap);
    this.reader.offer(seq, picture);
    this.framesSent++;
    const r = await this.call('POST', '/live/frame', {
      session_id: id, capture_id: capture, seq, jpeg_base64: picture.data, ...regions, capture_ms: captureMs + performance.now() - compared,
      width: picture.width, height: picture.height, captured_at: picture.at / 1000, change_ratio: picture.change,
      window: bounds, screens, views: picture.views, left, focus: target?.bounds ?? null, pid: target?.pid ?? 0, window_id: target?.windowId ?? 0,
    });
    if (this.seq !== seq || !current() || r.body?.reason === 'stale_capture') return;
    if (r.status !== 200 || r.body?.taken !== true) {
      this.withdraw('desktop_frame_refused');
      return;
    }
    if (this.pageText && this.seq === seq && this.allowed()) this.surface = { picture, screens, target };
  }

  private syncWatch() {
    this.watch(this.active && this.on && this.helperUp && this.needsMonitor &&
      !!(this.inputToken || this.practiceToken));
  }

  /** Aims the stream at the front window readGate allows, or stops it. `retry`: the start after a `stream.ended`. */
  private sync(retry = false): void {
    if (this.active && this.on && !this.policy()) return;
    this.syncWatch();
    if (!this.captureId) {
      if (this.target) this.stopStream();
      this.stopDesktop();
      return;
    }
    // Don't wait out the camera startup timeout on a known privacy refusal. Never switch
    // to a later, unrelated window. Ignore transient focus on our own panel during handoff.
    const sample = this.sample;
    if (this.awaitingFirstFrame && !this.target && !this.release && sample && !this.ports.panelFocused()) {
      const w = sample.front, own = this.ports.ownPids();
      const blocked = !this.desktop && w?.pid && !own.includes(w.pid) &&
        captureBlockReason({ window: w, incognito: sample.frontIncognito, secureInput: sample.secureInput }, this.ports.blacklist(), own);
      if (sample.secureInput || blocked === 'blacklisted' || blocked === 'incognito' || blocked === 'browser_unknown') {
        const capture = this.captureId;
        this.captureId = null;
        void this.call('POST', '/live/invalidate', {
          session_id: this.sessionId, capture_id: capture, seq: ++this.seq, error: 'blocked',
        });
        return;
      }
    }
    if (this.desktop) {
      const s = this.sample;
      if (!this.active || !this.on || !this.helperUp || !s || s.locked || s.asleep || s.secureInput || this.ports.paused()) {
        this.stopDesktop();
      } else if (!this.release && !this.failed && this.ports.frames) {
        this.holdCapture(true);
        const current = this.captureId;
        this.release = this.ports.frames.share(this.fps, this.frameSide ?? 2560,
          async frame => { if (current === this.captureId) await this.desktopFrame(frame); }, reason => {
            if (current !== this.captureId) return;
            if (reason === 'view_changed') return this.invalidateDesktop();
            if (reason === 'paused') return this.stopDesktop();
            if (reason === 'permission_denied') return this.withdraw('desktop_permission_denied', reason);
            this.withdraw('desktop_capture_failed', 'capture_failed');
          }, this.video, this.oneDisplay);
      }
      return;
    }
    const want = this.active && this.on && this.helperUp ? this.front() : null;
    const t = this.target;
    if (want === null) {
      if (t !== null) this.stopStream();
      return;
    }
    if (t !== null && t.pid === want.pid && t.windowId === want.windowId) return;
    if (!retry) this.retryLeft = true;
    void this.startStream(want);
  }

  /** The front window when readGate lets it be streamed; a refusal is logged once per window and reason. */
  private front(): { pid: number; windowId: number } | null {
    const s = this.sample, front = s?.front ?? null;
    if (s === null) return null;
    if (this.captureSource !== null) {
      if (!front?.bundleId || !this.captureId) return null;
      const candidates = ['app:' + front.bundleId.toLowerCase()];
      if (mayBePrivate(front.bundleId) && front.urlHost && s.frontIncognito === false) {
        candidates.push('host:' + front.urlHost.toLowerCase());
      }
      if (!candidates.some(key => createHash('sha256').update(this.captureId + key).digest('hex') === this.captureSource)) return null;
    }
    const refusal = front === null || front.pid === null || front.windowId === null ? 'no_window'
      : readGate({ window: front, incognito: s.frontIncognito, secureInput: s.secureInput }, { purpose: 'live',
        rules: this.ports.blacklist(), ownPids: this.ports.ownPids(), screenOff: s.locked || s.asleep, paused: this.ports.paused(),
        // A picture has no text to redact.
        redact: false }).refusal;
    const key = refusal === null ? null : `${front?.windowId ?? 0}:${refusal}`;
    if (key !== this.loggedRefusal) {
      this.loggedRefusal = key;
      if (refusal !== null) this.ports.log(`LIVE not_streamed window=${front?.windowId ?? 0} reason=${refusal}`);
    }
    return refusal === null ? { pid: front!.pid!, windowId: front!.windowId! } : null;
  }

  private async startStream(want: { pid: number; windowId: number }, moving = false): Promise<void> {
    const target: Target = { ...want, stopped: false, moving };
    this.dropFrames(undefined, moving);
    this.target = target;
    return this.openStream(target);
  }

  /** Starts the helper's stream of `target`, the target now. */
  private async openStream(target: Target): Promise<void> {
    const generation = ++this.generation;
    if (this.video) {
      // The new decoder ticket first: closing the old one alone would close the decoder window before it opens again.
      const old = this.decoder;
      this.decoder = this.ports.frames?.windowVideo() ?? null;
      old?.close();
    }
    // The system shows our capture as recording from its start.
    this.holdCapture(true);
    const r = await this.ports.helper.request('stream.start', {
      pid: target.pid, window_id: target.windowId, max_fps: this.fps, ...(this.video && { video: true }), ...(this.frameSide !== null && { max_side: this.frameSide }),
    });
    if (generation !== this.generation) return;
    if (r.ok) {
      this.ports.log(`LIVE stream window=${target.windowId} replaced=${r.result.replaced === true}`);
      return;
    }
    this.ports.log(`LIVE stream.start failed window=${target.windowId} code=${r.error.code}`);
    target.stopped = true;
    this.decoder?.close();
    this.decoder = null;
    if (r.error.code === 'permission_denied') return this.withdraw('stream_permission_denied', 'permission_denied');
    if (r.error.code === 'no_encoder' && this.video) return this.asJpeg(target);
    this.dropFrames('capture_failed');
    this.holdCapture(false);
    // A failed move can leave the last window's stream running.
    void this.ports.helper.request('stream.stop', {});
  }

  /** No H.264 encoder on this machine: JPEG frames for the rest of the session. The same target streams again, and what
   *  agentd has of the view stays, as no frame of the failed stream reached it. */
  private asJpeg(target: Target): Promise<void> {
    this.video = false;
    this.decoder?.close();
    this.decoder = null;
    if (target !== this.target) return Promise.resolve();
    // A pause, a lock or another front window since the video start reaches sync() only with the next sample.
    const front = this.front();
    if (!this.allowed() || front?.pid !== target.pid || front.windowId !== target.windowId) {
      this.stopStream();
      this.sync();
      return Promise.resolve();
    }
    target.stopped = false;
    return this.openStream(target);
  }

  private stopStream(error?: 'permission_denied' | 'capture_failed'): void {
    const t = this.target;
    this.forget(error);
    if (t === null) return;
    this.ports.log(`LIVE stream stopped window=${t.windowId}`);
    void this.ports.helper.request('stream.stop', {});
  }

  /** No stream runs from here on. */
  private forget(error?: 'permission_denied' | 'capture_failed'): void {
    this.generation += 1;
    this.dropFrames(error);
    this.target = null;
    this.decoder?.close();
    this.decoder = null;
    this.holdCapture(false);
  }

  private dropFrames(error?: 'permission_denied' | 'capture_failed', moving = false): void {
    this.windowImage = null;
    this.windowGap = false;
    if (!moving) this.notes.seen(null);
    this.reader.reset();
    this.changes.reset();
    this.surface = null;
    this.latest = null;
    this.sending = false;
    if (this.target && this.active && this.sessionId && this.captureId) {
      this.layouts.clear();
      // Overtake an outstanding frame POST. agentd rejects frames below this sequence.
      void this.call('POST', '/live/invalidate', { session_id: this.sessionId, capture_id: this.captureId, seq: ++this.seq, ...(error && { error }),
        ...(moving && { moving: true }) });
    }
  }

  private holdCapture(on: boolean): void {
    if (on === this.owning) return;
    this.owning = on;
    this.own.note(on ? 1 : -1, this.ports.now());
  }

  private frame(data: Record<string, unknown>): void {
    const t = this.target;
    // The first frames can come before stream.start's answer.
    if (!this.active || !this.on || t === null || t.stopped) return;
    const frame = streamFrame(data, this.video);
    if (frame === null || frame.windowId !== t.windowId) return;
    t.framed = true;
    const ms = data.capture_ms;
    this.latest = { ...frame, gap: this.latest !== null, received: performance.now(),
      ...(typeof ms === 'number' && ms >= 0 && Number.isFinite(ms) && { nativeMs: ms }) };
    if (!this.sending) void this.send(t);
  }

  /** One in-flight request per source. A slow transport never queues intermediate images. */
  private async send(target: Target): Promise<void> {
    const frame = this.latest;
    if (!frame || this.target !== target || !this.sessionId || target.stopped) return;
    const permitted = this.front();
    if (permitted?.pid !== target.pid || permitted.windowId !== target.windowId) {
      this.sync();
      return;
    }
    this.latest = null;
    this.sending = true;
    try {
      await this.upload(target, frame);
    } finally {
      // A timeout can overtake the local proof as well as the HTTP acknowledgement.
      // Release this sender, never the next window's, even if the proof was discarded.
      if (target === this.target && !target.stopped) {
        this.sending = false;
        if (this.latest && this.allowed()) void this.send(target);
      }
    }
  }

  private async upload(target: Target, frame: PendingFrame): Promise<void> {
    let jpeg = frame.data;
    if (this.video) {
      const image = await this.decoder?.image({ avc: frame.data, width: frame.width, height: frame.height,
        at: frame.capturedAt * 1000, change: frame.changeRatio }).catch(() => null);
      if (target !== this.target || target.stopped || !this.sessionId) return;
      if (!image) {
        target.stopped = true;
        this.dropFrames('capture_failed');
        this.holdCapture(false);
        this.decoder?.close();
        this.decoder = null;
        void this.ports.helper.request('stream.stop', {});
        this.ports.notice('capture_failed');
        return;
      }
      const front = this.front();
      if (front?.pid !== target.pid || front.windowId !== target.windowId) {
        this.sync();
        return;
      }
      jpeg = image.data;
    }
    if (!await this.safeWindow(target) || target !== this.target || target.stopped || !this.allowed()) return;
    const seq = ++this.seq;
    const windowImage = { seq, pid: target.pid, windowId: target.windowId, jpeg, bounds: frame.bounds };
    const moved = target.moving || this.windowImage && !sameBounds(this.windowImage.bounds, frame.bounds);
    const gap = frame.gap || this.windowGap;
    this.windowGap = false;
    const prior = moved && !gap ? await this.notes.movedFrom(windowImage) : null;
    if (target !== this.target || target.stopped || this.seq !== seq || !this.allowed()) return;
    const picture = { data: jpeg, width: frame.width, height: frame.height };
    const regions = this.changes.offer(seq, picture, gap);
    this.reader.offer(seq, picture);
    this.framesSent++;
    const r = await this.call('POST', '/live/frame', {
      session_id: this.sessionId, capture_id: this.captureId, pid: target.pid, seq, jpeg_base64: jpeg, ...regions, ...(prior !== null && { moved_from: prior }),
      width: frame.width, height: frame.height, window_id: frame.windowId,
      ...(frame.nativeMs !== undefined && { capture_ms: frame.nativeMs + performance.now() - frame.received }),
      window: frame.bounds, captured_at: frame.capturedAt, change_ratio: frame.changeRatio,
    });
    if (target !== this.target || target.stopped) return;
    if (r.body?.reason === 'stale_capture') return;
    if (r.status !== 200 || (r.body?.taken !== true && this.seq === seq)) {
      this.withdraw('frame_refused');
      return;
    }
    if (this.seq === seq && this.allowed()) {
      target.moving = false;
      if (moved || this.windowImage?.jpeg !== jpeg) this.notes.seen(null);
      this.windowImage = windowImage;
      if (prior !== null) this.notes.seen(windowImage);
    }
    if (this.pageText && this.seq === seq && this.allowed()) {
      this.surface = {
        picture: { data: jpeg, width: frame.width, height: frame.height },
        screens: [frame.bounds], target: { windowId: target.windowId, bounds: frame.bounds },
      };
    }
  }

  private ended(data: Record<string, unknown>): void {
    const t = this.target;
    if (t === null || t.stopped || data.window_id !== t.windowId) return;
    // The Windows helper finds it has no encoder only once streaming: its video stream fails before the first frame.
    if (this.video && !t.framed && data.reason !== 'window_gone') {
      this.ports.log(`LIVE stream ended window=${t.windowId} reason=${String(data.reason)} before a video frame`);
      return void this.asJpeg(t);
    }
    this.generation += 1;
    t.stopped = true;
    this.decoder?.close();
    this.decoder = null;
    this.dropFrames(!this.retryLeft && data.reason !== 'window_gone' ? 'capture_failed' : undefined);
    this.holdCapture(false);
    this.ports.log(`LIVE stream ended window=${t.windowId} reason=${String(data.reason)}`);
    if (!this.retryLeft) return;
    // Once, on the window in front now; a target left failed waits for the front window to change.
    this.retryLeft = false;
    this.target = null;
    this.sync(true);
  }

  private async call(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<AgentdReply> {
    try {
      return await this.ports.agentd.json(method, path, body);
    } catch {
      return { status: 0, body: null };
    }
  }
}
