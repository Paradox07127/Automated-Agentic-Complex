// User-initiated collaboration only: the shared pictures of the displays, or of the front window alone.
import type { BarDoing } from '../../../../../protocol/ui-bridge/collaboration.mts';
import type { CollaborationState } from '../../../../../protocol/ui-bridge/desktop.mts';
import { collaborationState, interruptDone } from './summary.ts';
import { actionsOn, watchActions } from './activity.ts';
import type { PageAnchor, PageFit, PageSurface } from './page-surface.ts';
import { type FrameHub, type DesktopFrame, type Share, type ShareOptions } from './frames.ts';
import { type AttentionSample, type BlacklistRules, decodeRect, type Rect, type Tab } from '../../common/attention.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { contains, type PanelRequest, RESPONDING_PHASES } from '../../common/capture.ts';
import { readGate } from '../../common/capture-rules.ts';
import type { HelperPort } from '../../common/push-to-talk.ts';
import { type AgentdReply, OwnCapture } from '../../common/screen-context.ts';
import { finite, parseJson, str } from '../../common/json.ts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';
import { slip } from '../log.ts';
import type { UserInput } from '../control/host.ts';

export interface LiveStreamPorts {
  changed(state: CollaborationState): void;
  measurePage(at: PageAnchor, surface: PageSurface): PageFit | undefined;
  frames?: Pick<FrameHub, 'share'>;
  panel(id: string | null, scope: CollaborationState['scope'], standby?: boolean): void;
  panelFocused(): boolean;
  pointer(): { x: number; y: number };
  notice(code: string, request?: PanelRequest): void;
  doing(doing: BarDoing): void;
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

interface Action {
  at: number;
  kind: 'window' | 'click' | 'context_menu' | 'shortcut' | 'submit';
  label?: string;
  role?: string;
  keys?: string;
}

/** What she is at, with agentd's number of it, which grows through the session. */
interface Step { n: number; at: NonNullable<BarDoing['step']> }
const STAGES: readonly unknown[] = ['think', 'act', 'view', 'look', 'search', 'user', 'count', 'reconnect'] satisfies Step['at']['stage'][];
const NEEDS: readonly unknown[] = ['accessibility', 'input_monitoring', 'computer_use', 'busy', 'picture'] satisfies BarDoing['need'][];
const NOTHING: BarDoing = { step: null, need: null };

function stepOf(value: unknown): Step | null {
  const s = asObject(value);
  if (!s || !finite(s.n) || !finite(s.since) || !STAGES.includes(s.stage)) return null;
  return { n: s.n, at: { stage: s.stage as Step['at']['stage'], since: Math.round(s.since * 1000),
    ...(typeof s.op === 'string' && { op: s.op }), ...(typeof s.name === 'string' && { name: s.name }) } };
}

/** An answer of hers needed no picture. */
function needOf(value: unknown, answered: boolean): BarDoing['need'] {
  return NEEDS.includes(value) && !(answered && value === 'picture') ? value as BarDoing['need'] : null;
}

/** Two Escape presses this close (seconds) stop her. */
const ESCAPE_TWICE_S = 1;
export class LiveStream {
  private readonly ports: LiveStreamPorts;
  private summary = collaborationState({});
  private readonly own = new OwnCapture();
  private active = false;
  private scope: CollaborationState['scope'] = 'display';
  /** The display the model chose as the large view. */
  private display: Rect | null = null;
  private pageText = false;
  private surface: PageSurface | null = null;
  private readonly layouts = new Map<string, PageFit>();
  private share: Share | null = null;
  private view: Pick<DesktopFrame, 'front' | 'masks'> | null = null;
  private lastFront: number | null = null;
  private recent: Action[] = [];
  private sending = false;
  private failed: 'connection_failed' | 'permission_denied' | 'capture_failed' | 'stopped' | null = null;
  private helperUp = false;
  private grant: BlacklistRules | null = null;
  /** The largest picture the model takes as it is. */
  private limit: Pick<ShareOptions, 'side' | 'patches'> | null = null;
  private sample: AttentionSample | null = null;
  /** agentd's live session; null while none is on. */
  private sessionId: string | null = null;
  private opening?: { scope: CollaborationState['scope'] | null; panel?: AbortSignal; id?: string | null; waiting?: Record<string, unknown> };
  private captureId: string | null = null;
  /** The capture failed under this id: agentd gives another one when it wants the next. */
  private brokenCapture: string | null = null;
  private awaitingFirstFrame = false;
  private seq = 0;
  private watching = false;
  private needsMonitor = false;
  private inputToken: string | null = null;
  private shown = { token: '', label: '' };
  private step: Step | null = null;
  /** The number of this session's newest step. */
  private steps = 0;
  private doing = NOTHING;
  /** agentd's last notice with a step: all of it but the step, and that. */
  private told: { words: string; step: Step } | null = null;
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
  }

  status(): CollaborationState { return this.summary; }

  /** The session can arrive over the feed before or after the start request returns. */
  starting(scope: CollaborationState['scope'] | null, panel?: AbortSignal) {
    if (!scope) this.withdraw('stopped');
    const opening = this.opening = { scope, panel, id: scope ? undefined : null };
    return (result: AgentdReply | null) => {
      const current = this.opening;
      if (current !== opening) return;
      current.id = result?.status === 200 && typeof result.body?.session_id === 'string' ? result.body.session_id : null;
      const waiting = current.waiting;
      current.waiting = undefined;
      if (waiting) this.state(waiting);
    };
  }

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

  /** Escape twice, whichever app has the keyboard; the rest of the user's input is the control host's to watch. */
  private watch(on: boolean) {
    if (on === this.watching) return;
    this.watching = on;
    this.escapeAt = null;
    const request = (params: Record<string, unknown>) => this.ports.helper.request('input.watch', params, undefined, 'live').catch(() => {});
    // Another watcher can keep the watch on after this stop: turn the Escape reports off first.
    if (!on) void request({ enabled: true, escape: false });
    void request(on ? { enabled: true, escape: true } : { enabled: false });
  }

  /** The user's own input came in on her request `run`. */
  aside(run: string, kind: UserInput): void {
    if (!this.sessionId) return;
    this.inputsTaken++;
    void this.input('aside', { token: run, kind });
  }

  /** Stops sharing here at once. It asks agentd to end too, but for a stop by the user, which the caller tells it of. */
  withdraw(cause: string, id = this.sessionId) {
    if (!id || id !== this.sessionId || this.failed) return;
    if (cause === 'stopped') {
      // Ignore the old grant on replay until the user starts another session.
      this.opening ??= { scope: null, id: null };
      this.logEnded(cause);
      return this.state({ ended: 'stopped' });
    }
    const error = cause === 'permission_denied' || cause === 'capture_failed' ? cause : undefined;
    this.failed = error ?? (cause === 'start_cancelled' ? 'stopped' : 'connection_failed');
    this.withdrawn = cause;
    this.logEnded(cause);
    this.ports.panel(null, this.scope);
    this.watch(false);
    this.stopShare(error, !!error);
    this.inputToken = null;
    this.noticeVersion++;
    this.report({ ended: this.failed });
    // A capture error has ended the named grant with its invalidate. Other losses need an explicit end.
    if (!error) void this.input('end');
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
      !this.sample.asleep && !!this.share;
  }

  /** agentd runs (true) or stopped (false); the stream works only while the plug-in is on too. */
  agentd(running: boolean): void {
    const on = this.ports.enabled(), active = running && on;
    if (!on || !running && (this.opening || this.failed)) this.opening = { scope: null, id: null };
    if (active === this.active) {
      // The plug-in can go off while the bar is on standby for an agentd that ended.
      if (!on) this.ports.panel(null, this.scope);
      return;
    }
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
    this.captureId = this.sessionId = this.inputToken = this.panelPhase = null;
    this.watch(false);
    this.ports.panel(null, this.scope, on);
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
    if (this.recent.length) this.expire(this.ports.now());
    this.sync();
    if (old?.windowId !== sample.front?.windowId || old?.title !== sample.front?.title) this.share?.refresh();
  }

  /** `shown` is the front window, and may be shared. Background observation can omit titles and tabs: the checked picture gives those. */
  private sharedFront(shown: NonNullable<DesktopFrame['front']>) {
    const sample = this.sample!;
    const front = this.front({ title: sample.front?.title ?? shown.title, host: sample.front?.urlHost ?? shown.host,
      incognito: sample.frontIncognito ?? shown.incognito });
    return front?.pid === shown.pid && front.windowId === shown.windowId;
  }

  event(name: string, data: Record<string, unknown>): void {
    if (name === 'input.activity') this.activity(data);
    if (name !== 'input.action' || this.sending || !this.view?.front || !actionsOn(this.ports.helper)) return;
    const { front } = this.view, { kind, pid } = data;
    if (front.pid !== pid || !this.allowed() || !this.sharedFront(front)) return;
    if (kind !== 'click' && kind !== 'context_menu' && kind !== 'shortcut' && kind !== 'submit') return;
    const target = asObject(data.target), title = str(target?.window_title);
    if (title === null || title !== front.title) return;
    const label = str(target?.label), role = str(target?.role), keys = kind === 'shortcut' && str(data.keys);
    this.remember({ kind, at: this.ports.now(), ...(label && { label: [...label].slice(0, 80).join('') }),
      ...(role && { role: [...role].slice(0, 40).join('') }), ...(keys && { keys: [...keys].slice(0, 40).join('') }) });
  }

  private expire(now: number) {
    while (this.recent.length && now - this.recent[0].at > 60_000) this.recent.shift();
  }

  private remember(action: Action) {
    this.recent.push(action);
    if (this.recent.length > 6) this.recent.shift();
  }

  controlInput(phase: 'sending' | 'typing' | 'sent' | 'refused') {
    const begins = phase === 'sending' || phase === 'typing';
    if (begins) this.share?.beforeInput();
    else if (this.sending) {
      // Her input may have brought a different window forward.
      if (phase === 'sent') this.lastFront = null;
      this.share?.afterInput();
    }
    this.sending = begins && !!this.share;
  }

  /** The panel posts both partial and final words directly to /live/input. */
  withActivity(body: unknown): Record<string, unknown> | null {
    const fields = asObject(body);
    if (!fields || fields.session_id !== this.sessionId || fields.phase !== 'draft_words' && fields.phase !== 'text') return fields;
    const front = this.view?.front;
    // With the bar in front, the picture is still of the window behind it.
    if (!this.allowed() || !front || !this.ports.panelFocused() && !this.sharedFront(front)) return { ...fields, activity: {} };
    const now = this.ports.now();
    this.expire(now);
    const events = this.recent.map(({ at, ...e }) => ({ ...e, ago: Math.max(0, now - at) / 1000 }));
    const pointer = this.pointerIn(this.view!);
    return { ...fields, activity: { events, ...(pointer && { pointer }) } };
  }

  /** Where the mouse is, if what was shared there shows it. */
  private pointerIn({ front, masks }: Pick<DesktopFrame, 'front' | 'masks'>) {
    const { x, y } = this.ports.pointer(), point = { x, y, width: 1, height: 1 };
    return (this.scope === 'display' || !!front && contains(front.bounds, point)) && !masks.some(m => contains(m, point)) ? { x, y } : null;
  }

  private activity({ own, key, at }: Record<string, unknown>): void {
    if (!this.sessionId) return;
    if (own === true) this.inputsOwn++;
    else if (key === 'escape' && this.inputToken) this.escape(at, this.inputToken);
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
    this.ports.log('LIVE stop by escape twice');
    const id = this.sessionId;
    void this.input('interrupt', { token }).then(reply => {
      if (id !== this.sessionId || token !== this.inputToken) return;
      if (!interruptDone(reply)) return this.ports.notice('connectionError');
      this.inputToken = null;
      this.syncWatch();
    });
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
      if (e.event === 'live.notice' && this.policy()) this.notice(snapshot, false, stepOf(snapshot.step));
      const { capture_id, window_id, x, y } = snapshot;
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
    } else if (this.panelPhase) this.notice({ code: 'ready' }, false, phase === 'reconnecting' ? this.step : null);
  }

  /** A request runs: pictures come faster, from now. */
  private busy(phase: string | null) {
    const was = this.panelPhase !== null;
    this.panelPhase = phase;
    if (!was && phase !== null) this.share?.refresh();
  }

  private waitingForHost(code: string) {
    return ['acting', 'yielding', 'review', ...RESPONDING_PHASES, 'responding'].includes(code);
  }

  private tell(step: Step | null, need: BarDoing['need']) {
    if (step && step.n < this.steps) step = this.step;
    this.step = step;
    if (step) this.steps = step.n;
    const doing = { step: step && step.at, need };
    if (JSON.stringify(doing) === JSON.stringify(this.doing)) return;
    this.doing = doing;
    this.ports.doing(doing);
  }

  private notice(data: Record<string, unknown>, privateCard: boolean, step: Step | null = null) {
    const { code, token, hint, label } = data;
    if (typeof code !== 'string') return;
    const runs = this.waitingForHost(code);
    if (!privateCard) {
      const was = this.told, words = JSON.stringify([code, token, hint, data.private, data.monitor]);
      this.told = step && { words, step };
      // A new stage alone: what she said is as it was, and a read of it goes on. The line that was lost brings both at once.
      if (step && was?.words === words && step.n > was.step.n && step.at.stage !== 'reconnect' && was.step.at.stage !== 'reconnect') return this.tell(step, null);
    } else if (!runs) this.told = null;
    this.noticeVersion++;
    this.tell(privateCard && runs ? this.step : step, runs ? null : needOf(data.need, data.answer === true || code === 'answer'));
    this.busy(runs ? code : null);
    const stoppable = code === 'acting' || code === 'yielding' || (code === 'readingView' && data.monitor === true);
    this.inputToken = stoppable && typeof token === 'string' ? token : null;
    this.syncWatch();
    if (code === 'ready' && data.answer === true) {
      void this.refreshPanel();
      return;
    }
    if (code === 'answer' && privateCard && typeof token === 'string' && typeof label === 'string') {
      this.ports.notice('answer', { token, label });
      return;
    }
    if (typeof token === 'string' && (this.inputToken || (runs && code !== 'review'))) {
      // A private text comes with the panel read: until then the last one of the same act stays up.
      const kept = data.private === true && this.shown.token === token ? this.shown.label : '';
      this.shown = { token, label: typeof hint === 'string' ? hint : typeof label === 'string' ? label : kept };
      this.ports.notice(code, { ...this.shown });
      if (data.private === true) void this.refreshPanel();
    } else if (code !== 'review') this.ports.notice(code);
    else if (!privateCard) void this.refreshPanel();
    else if (typeof token === 'string' && typeof label === 'string') this.ports.notice(code, { token, label });
  }

  private async readState(): Promise<void> {
    const states = ++this.states;
    const pending = this.panelPhase;
    const version = this.noticeVersion, before = this.step;
    const r = await this.call('GET', '/live/state');
    if (!this.active) return;
    if (states !== this.states) {
      if (this.panelPhase && r.body?.session_id === this.sessionId) {
        const step = stepOf(r.body.step);
        // An answer without one may be from before the step that came meanwhile.
        if (step || before === this.step) this.tell(step, null);
      }
      // A public snapshot can repeat the phase of a different turn without its token.
      if (this.panelPhase && version === this.noticeVersion) void this.refreshPanel();
      return;
    }
    if (r.status !== 200 || r.body === null) {
      this.withdraw('state_read_failed');
      return;
    }
    this.state(r.body);
    if (version !== this.noticeVersion || !this.sessionId) return;
    if (this.failed) {
      // If the shutdown request was lost, only end the same grant. Never re-open its sources.
      return void this.input('end');
    }
    if (r.body.panel_pending === true && r.body.wanted === true) {
      if (typeof r.body.phase === 'string') this.busy(r.body.phase);
      void this.refreshPanel();
    } else if (r.body.panel_answer === true && r.body.wanted === true) {
      void this.refreshPanel();
    } else if (pending) this.notice({ code: 'ready' }, false);
    this.tell(stepOf(r.body.step), needOf(r.body.need, r.body.panel_answer === true));
  }

  private async refreshPanel() {
    const id = this.sessionId, version = ++this.noticeVersion;
    if (!id || !this.policy()) return;
    const r = await this.input('panel');
    if (this.sessionId !== id || version !== this.noticeVersion || !this.policy()) return;
    if (r.status !== 200 || !r.body) return this.withdraw('panel_read_failed');
    this.notice(r.body, true);
  }

  private state(s: Record<string, unknown>): void {
    const id = s.on === true && typeof s.session_id === 'string' ? s.session_id : null;
    const replaced = this.sessionId !== id, on = id !== null, was = this.sessionId !== null;
    const opening = this.opening;
    if (opening && opening.id === undefined) {
      opening.waiting = id && replaced ? s : undefined;
      if (opening.waiting) return;
    }
    this.awaitingFirstFrame = s.phase === 'readingView' && !s.receiving;
    const capture = id && s.wanted === true && !s.dormant && s.phase !== 'dormant' && s.phase !== 'paused' &&
      typeof s.capture_id === 'string' && s.capture_id ? s.capture_id : null;
    if (this.captureId !== capture) {
      // A response or cancellation closes the local track. Do not invalidate a newer request.
      this.captureId = null;
      this.stopShare();
      if (capture) this.layouts.clear();
      this.captureId = capture;
    }
    if (s.scope === 'display' || s.scope === 'window') this.scope = s.scope;
    const display = decodeRect(s.display), turned = JSON.stringify(display) !== JSON.stringify(this.display);
    this.display = display;
    if (turned && this.share) {
      this.clearActivity();
      this.seq++; // The previous display's frame may still be on its way.
    }
    if (replaced || !s.wanted) this.layouts.clear();
    this.needsMonitor = on && s.watch_input === true;
    if (replaced) {
      if (this.sessionId) this.logEnded(this.withdrawn ?? (id ? 'replaced' : 'agentd_ended'));
      this.started = this.ports.now();
      this.loggedEnd = null;
      this.framesSent = this.inputsOwn = this.inputsTaken = 0;
      this.withdrawn = null;
      this.watch(false);
      this.stopShare();
      this.failed = null;
      this.surface = null;
      this.pageText = s.page_text === true;
      this.sessionId = id;
      this.panelPhase = this.step = this.told = null;
      this.steps = 0;
      this.doing = NOTHING;
      this.grant = id ? this.ports.blacklist() : null;
      this.inputToken = null;
      if (id && opening) {
        if (opening.panel?.aborted || opening.id !== id || opening.scope !== s.scope) return this.withdraw('start_cancelled');
        this.opening = undefined;
      }
      // Release the grant normally. Only the visible entry survives a lost connection.
      const standby = !id && ['connection_failed', 'connection_lost', 'response_failed', 'provider_error'].includes(s.ended as string);
      this.ports.panel(id, this.scope, standby);
    }
    if (typeof s.frame_side === 'number') this.limit = { side: s.frame_side, ...(typeof s.frame_patches === 'number' && { patches: s.frame_patches }) };
    if (on !== was) {
      this.ports.log(on ? 'LIVE session on' : `LIVE session off ended=${typeof s.ended === 'string' ? s.ended : 'none'}`);
    }
    this.sync();
    if (turned) this.share?.refresh();
    if (!this.failed || !on) this.report(s, replaced);
  }

  private clearActivity() {
    this.view = null;
    this.recent = [];
  }

  /** What was seen no longer stands. Overtakes an outstanding frame POST: agentd rejects frames below this sequence. `end`: the
   *  collaboration is over for `error`. */
  private dropView(error?: string, end = false) {
    this.clearActivity();
    if (this.captureId) this.layouts.clear();
    this.surface = null;
    if (this.sessionId && this.captureId) {
      void this.call('POST', '/live/invalidate', { session_id: this.sessionId, capture_id: this.captureId, seq: ++this.seq, ...(error && { error }), ...(end && { end }) });
    }
  }

  private stopShare(error?: string, end = false) {
    if (!this.share) return;
    void watchActions(this.ports.helper, 'live', false);
    this.lastFront = null;
    this.sending = false;
    this.share.stop();
    this.share = null;
    this.own.note(-1, this.ports.now());
    this.ports.log('LIVE share off');
    this.dropView(error, end);
  }

  private startShare(frames: Pick<FrameHub, 'share'>) {
    const capture = this.captureId!;
    // The system shows our capture as recording from its start.
    this.own.note(1, this.ports.now());
    this.ports.log('LIVE share on scope=' + this.scope);
    void watchActions(this.ports.helper, 'live', true);
    this.share = frames.share({ ...this.limit!, only: this.scope === 'window', chosen: () => this.display,
      busy: () => this.panelPhase !== null },
    async frame => capture === this.captureId && this.send(frame), reason => {
      if (capture === this.captureId) this.lost(reason);
    });
  }

  private lost(reason: string) {
    if (reason === 'view_changed' || reason === 'paused') return this.dropView();
    if (reason === 'permission_denied') return this.withdraw(reason);
    if (reason.startsWith('blocked:')) {
      this.ports.log('LIVE not_shared reason=' + reason.slice('blocked:'.length));
      // The one asking now need not wait out the first picture's time limit.
      return this.dropView(this.awaitingFirstFrame && !this.ports.panelFocused() ? 'blocked' : undefined);
    }
    if (this.panelPhase !== null) return this.withdraw('capture_failed');
    this.brokenCapture = this.captureId;
    this.stopShare('capture_failed');
  }

  private async send({ picture, screens, target, chosen, front, masks }: DesktopFrame) {
    const id = this.sessionId, capture = this.captureId;
    const current = () => this.sessionId === id && this.captureId === capture;
    if (!this.allowed()) return false;
    const seq = ++this.seq, pointer = this.pointerIn({ front, masks });
    this.framesSent++;
    const r = await this.call('POST', '/live/frame', {
      session_id: id, capture_id: capture, seq, jpeg_base64: picture.data,
      width: picture.width, height: picture.height, captured_at: picture.at / 1000, changed: picture.changed, ...(chosen && { chosen }),
      ...(picture.changedRows && { changed_rows: picture.changedRows }), ...(pointer && { pointer }),
      screens, views: picture.views, focus: target?.bounds ?? null, pid: target?.pid ?? 0, window_id: target?.windowId ?? 0,
    });
    if (this.seq !== seq || !current() || r.body?.reason === 'stale_capture') return false;
    if (r.status !== 200 || r.body?.taken !== true) {
      this.withdraw('frame_refused');
      return false;
    }
    if (!this.allowed()) return false;
    this.view = { front, masks };
    if (front && this.sharedFront(front)) {
      if (!this.sending && this.lastFront !== null && front.windowId !== this.lastFront && front.title) {
        this.remember({ kind: 'window', label: [...front.title].slice(0, 80).join(''), at: this.ports.now() });
      }
      this.lastFront = front.windowId;
    }
    if (this.pageText) this.surface = { picture, screens, target };
    return true;
  }

  private syncWatch() {
    this.watch(!!this.sessionId && this.helperUp && this.needsMonitor && !!this.inputToken);
  }

  private sync(): void {
    if (this.sessionId && !this.policy()) return;
    this.syncWatch();
    if (!this.captureId) return this.stopShare();
    const s = this.sample;
    if (!s || this.failed || !this.helperUp || s.locked || s.asleep || this.ports.paused()) {
      this.stopShare();
    } else if (!this.share && this.ports.frames && this.brokenCapture !== this.captureId) this.startShare(this.ports.frames);
  }

  /** The front window when readGate lets it be shared; `page` is what was read of it since the sample. */
  private front(page: Tab & { title: string | null }): { pid: number; windowId: number } | null {
    const s = this.sample, front = s?.front ?? null;
    if (s === null) return null;
    const refusal = front === null || front.pid === null || front.windowId === null ? 'no_window'
      : readGate({ window: { ...front, title: page.title, urlHost: page.host },
        incognito: page.incognito, secureInput: s.secureInput }, { purpose: 'live',
        rules: this.ports.blacklist(), ownPids: this.ports.ownPids(), screenOff: s.locked || s.asleep, paused: this.ports.paused() });
    return refusal === null ? { pid: front!.pid!, windowId: front!.windowId! } : null;
  }

  private input(phase: string, fields: Record<string, unknown> = {}): Promise<AgentdReply> {
    return this.call('POST', '/live/input', { session_id: this.sessionId, phase, ...fields });
  }

  private async call(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<AgentdReply> {
    try {
      return await this.ports.agentd.json(method, path, body);
    } catch (e) {
      slip(e);
      return { status: 0, body: null };
    }
  }
}
