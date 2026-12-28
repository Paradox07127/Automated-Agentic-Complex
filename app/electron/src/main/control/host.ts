// Computer control over the platform helper: agentd's desktop tools come in as `control.request` events, the plug-ins and
// refusals are checked here (src/common/computer-control.ts), and only then does the helper observe, act or read. One request
// runs at a time; a Stop, a cancel or the user's own input interrupts at once and is cleaned up after it.
import { rmSync } from 'node:fs';
import { win32 } from 'node:path';
import { i18n } from '../../common/i18n.ts';
import { type BlacklistRules, pageOwner, type RawWindow, sampleKnown, type Tab, windowTab } from '../../common/attention.ts';
import {
  ACTIONS, actParams, ASIDE_MS, chooseApp, type ComputerUseActivity, type ComputerUsePhase, type RunningApp,
  computerUseState, type ControlEnabled, ControlError, type ControlReadState, controlRefusal, type ControlRequest, type ControlResponse,
  type ControlTarget, decodeApps, decodeRequest, defaultAction, displayText, DRIVER, errorResponse, helperFailure,
  lookalikes, observedElements, observedTree, okResponse, POINT_ACTIONS, sameFrame, sameRead, sameTarget,
  SETTLE_BUSY_MAX_MS, SETTLE_MAX_MS, AX_RETRY_MS, SETTLE_STEP_MS, showsBusy, targetJSON, USER_QUIET_MS,
} from '../../common/computer-control.ts';
import type { HelperPort } from '../../common/push-to-talk.ts';
import { parseJson } from '../../common/json.ts';
import type { StreamEvent } from '../../common/page.ts';
import { PushSource } from '../../common/push.ts';
import { decodeWindows } from '../../common/screen-context.ts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';
import type { C12ControlStep, HelperOp, HelperResults } from '../../common/ops.generated.ts';
import { windowsFolders } from '../platform/index.ts';

const PIPES = '\\\\.\\pipe\\';

export interface ControlPorts {
  /** `signal`'s abort sends C12 `cancel` for the request in flight; `watcher`: HelperSupervisor.request's. */
  helper: HelperPort;
  /** `control.listen`'s endpoint (common/agentd.ts `controlEndpoint`). */
  endpoint: string;
  sharedCrop?(target: ControlTarget): Promise<string | null>;
  /** The collaboration works on this window of another display, which is not in front yet: its first action brings it there. */
  behind?(target: ControlTarget): boolean;
  /** The user's own input came in on the collaboration's request `run`: it waits, or ends, until `desktop_watch` answers. */
  aside?(run: string): void;
  input?(phase: 'sending' | 'sent' | 'refused'): void;
  /** False while a password field or a system prompt has the focus beside a picture the collaboration shares. */
  focusSafe?(): Promise<boolean>;
  /** config.json's `screen_reading` and `computer_use` plug-ins now; both off while config.json fails to load. */
  enabled(): ControlEnabled;
  /** `<agentd_state_dir>/blacklist.json`'s rules now. */
  blacklist(): BlacklistRules;
  /** This shell's processes (main and helper), never a target. */
  ownPids(): readonly number[];
  /** The collaboration bar holds the keyboard focus, or is handing it back. */
  panelFocused(): boolean;
  /** Unix milliseconds. */
  now(): number;
  /** Resolves after `ms`, or as soon as `signal` aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  /** A fresh unique id (an act's `action_id`). */
  newId(): string;
  log(line: string): void;
  /** Each published state, for the stack card. */
  onState(state: ComputerUseActivity): void;
}

/** The requests taken at once; cancel and release always get through. A queued request's act would still reach the window after
 *  agentd's wait for it ended, and the helpers leave this limit to the host. */
const EXECUTIONS = 4;
/** How long an observation can be acted on. */
const SNAPSHOT_MS = 60_000;
/** Below agentd's 5 s wait for an act. */
const USER_TYPING_WAIT_MS = 2500;
/** How long a direct key or text waits for the collaboration bar to give the keyboard back. */
const BAR_WAIT_MS = 1500, BAR_STEP_MS = 50;
/** The page of a window whose title is the same is read again after this, for a direct step. */
const TAB_MS = 300;
/** macOS: kCGPopUpMenuWindowLevel. */
const MENU_LAYER = 101;
/** Past this since the act came in, agentd's 5 s wait may have ended without it: it is not sent. */
const ACT_SEND_MS = 4500;
/** The phases of `computerUse.active` while no task that acted is going on. */
const WORKING_PHASES: readonly ComputerUsePhase[] = ['observing', 'executing', 'verifying'];
/** agentd's `agent_run` phases after which the run does nothing more: `waiting_user` goes on as another run. */
export const RUN_ENDS: readonly unknown[] = ['completed', 'failed', 'cancelled', 'interrupted', 'waiting_user'];

/** An interrupted request ends with its interruption's refusal. */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason;
}

/** One of agentd's runs, or its own session of many turns, from its first request to agentd's release of it. */
interface Run {
  readonly id: string;
  /** Aborted by its cancel or release and by a Stop: every request it sent before stops at its next step. */
  cancel: AbortController;
  /** A Stop ended it: refused until agentd releases it. */
  stopped: boolean;
  /** Its read asked this helper for the input watch. */
  watched: boolean;
  /** It acted: while any did, the user's input is watched. */
  acted: boolean;
  /** The user's input came in on it while no act of its own was at hand: its next act is `user_paused`. */
  intervened: boolean;
  /** The windows it acted in, until its release or cancel, a Stop, or the end of the helper or agentd. */
  readonly windows: Set<number>;
  /** It is a collaboration's request: it steps aside for the user's input and asks with `desktop_watch` when it may go on. */
  live: boolean;
  /** The user works since `since` and she waits until `until`, or for good once it is `taken`: nothing is read or acted on. */
  aside: { since: number; until: number; taken: boolean } | null;
  /** When the first of its acts in a row was refused because the user types in this app. */
  typingSince: number | null;
}

/** A window as the run `run` read it last; its key is the helper's snapshot id. */
interface Look {
  run: Run;
  target: ControlTarget;
  /** The window as the check after the read found it. */
  checked: ControlTarget;
  /** `ports.now` when it was read. */
  at: number;
  elements: Set<string>;
  text: boolean;
  /** The `inputRevision` its read began at; null when no input was watched since. */
  input: number | null;
  takeover: number;
  streaming: boolean;
  focused: string | null;
}

/** What `desktop_observe` and an act's readback answer with. */
type Read = ReturnType<typeof observedTree> & { snapshot_id: string; elements: ReturnType<typeof observedElements> } & Record<string, unknown>;

/** The actions that are one press, and what the helper checks of the window and the control before it. */
const PRESSES = ['press', 'click', 'double_click'], BEFORE_PRESS = ['target_changed', 'element_gone'];

export class ControlHost {
  /** `computerUse.onState`: protocol.ts `ComputerUseState` on every published state, none replayed. */
  readonly events = new PushSource('state', { replay: false });
  private readonly ports: ControlPorts;
  /** The live observations, one per run and window. */
  private readonly observed = new Map<string, Look>();
  private readonly runs = new Map<string, Run>();
  /** Unix milliseconds of the last Stop: a run that began before it is stopped also when its first request comes after. */
  private stoppedAt = -Infinity;
  /** A live turn keeps one writer across native reads. Other runs may still inspect the screen. */
  private writer: Run | null = null;
  /** Bumped by the user's own input, whether or not a session acted: an act on a snapshot read before it is not sent. */
  private inputRevision = 0;
  // A pointer nudge invalidates the old snapshot, but a live turn may obtain a fresh one after quiet.
  private takeoverRevision = 0;
  /** Unix milliseconds until new snapshots may be acted on. */
  private quietUntil = -Infinity;
  /** Unix milliseconds until a typed act may go after the user's keys in this app's own windows. */
  private ownKeyQuietUntil = -Infinity;
  private inputMonitorAvailable = false;
  private inputAsk = 0;
  /** The watch being turned on: whoever needs it meanwhile waits for the same answer. */
  private inputStarting: Promise<void> | null = null;
  /** What `inputBlocked` read last: the windows front to back, and the pages of the browsers among them it asked. */
  private tabs = new Map<string, { at: number; tab: Tab }>();
  private names = new Map<number, string | null>();
  private target: ControlTarget | null = null;
  private active = false;
  private shown: { phase: ComputerUsePhase; action: string } = { phase: 'ready', action: defaultAction() };
  private closed = false;
  private executing = 0;
  private tail: Promise<unknown> = Promise.resolve();
  /** Bumped when the helper goes: a request of an earlier helper is never answered, its `conn` is the new helper's. */
  private helperGeneration = 0;
  /** The act at hand, at the helper or while its window settles, and its run; every interruption aborts it with its own
   *  refusal. */
  private acting: { run: Run; abort: AbortController } | null = null;
  /** The request at hand sent its `control.act`: a refusal after may follow an input that ran. */
  private actSent = false;

  constructor(ports: ControlPorts) {
    this.ports = ports;
  }

  /** `computerUse.state`. */
  get computerUse(): ReturnType<typeof computerUseState> {
    return computerUseState(this.active, this.ports.enabled());
  }

  /** The helper said hello (true) or went (false). A new helper has no endpoint and no snapshots. */
  helper(running: boolean): void {
    if (this.closed) return;
    if (running) {
      void this.listen();
      return;
    }
    this.helperGeneration += 1;
    this.forget();
  }

  /** agentd started (true) or went (false). A new agentd has none of the old one's runs. */
  agentd(running: boolean): void {
    if (this.closed || running) return;
    for (const run of this.runs.values()) this.cancel(run, new ControlError('stopped', 'actionStopped'));
    this.forget();
    this.runs.clear();
  }

  /** The helper or agentd went: nothing read or begun with it goes on. */
  private forget(): void {
    // The supervisor would ask the next helper for the watch with no run left to give it up; a read there asks again.
    if (this.needsWatch()) void this.watchInput(false);
    this.writer = null;
    const working = this.working();
    for (const run of this.runs.values()) {
      run.watched = run.acted = false;
      run.windows.clear();
    }
    void this.enqueue(() => {
      this.dropObservations();
      if (working) this.publishRest();
    });
  }

  private needsWatch(): boolean {
    return [...this.runs.values()].some((run) => run.watched || run.acted);
  }

  /** A run that acted is not over. */
  private working(): boolean {
    return [...this.runs.values()].some((run) => run.windows.size > 0);
  }

  /** agentd's `/feed`: a run that ended is over here too, also when its release is lost. */
  feed(e: StreamEvent): void {
    const ended = !this.closed && e.event === 'agent_run' ? asObject(parseJson(e.data)) : null;
    if (typeof ended?.run_id !== 'string' || !RUN_ENDS.includes(ended.phase)) return;
    const run = this.runs.get(`character:${ended.run_id}`);
    if (run !== undefined) void this.release(run);
  }

  /** `run` is over: at once, as what the same session asks from now on is its next turn's. */
  private release(run: Run): Promise<void> {
    this.cancel(run, new ControlError('stopped', 'actionStopped'));
    this.runs.delete(run.id);
    return this.enqueue(async () => {
      if (this.writer === run) this.writer = null;
      if ((run.acted || run.watched) && !this.needsWatch()) await this.watchInput(false);
      this.dropObservations((o) => o.run === run);
      this.publishRest();
    });
  }

  /** A helper event: `control.request` is answered, `input.activity` is the user taking over unless it went to this app's
   *  own windows (`own`), where only a key counts: it holds the typed acts (`afterOwnTyping`). */
  event(name: string, data: Record<string, unknown>): void {
    if (this.closed) return;
    if (name === 'input.activity') {
      if (data.kind === 'mouse_up') return;
      if (data.own !== true) {
        // Escape twice is a stop, and once is none of the user's work.
        if (data.key !== 'escape') {
          this.userWorks(data.motion === 'nudge' && this.acting === null);
        }
        this.userIntervened(data.motion === 'nudge');
      }
      else if (data.kind === 'key') this.ownKeyQuietUntil = this.ports.now() + USER_QUIET_MS;
    } else if (name === 'control.request' && Number.isInteger(data.conn)) void this.serve(data.conn as number, data.request);
  }

  /** `computerUse.stop`: the act at hand is cancelled, and every run that began before is refused to its end. */
  stopControl(): Promise<void> {
    this.stoppedAt = this.ports.now();
    for (const run of this.runs.values()) {
      run.stopped = true;
      run.windows.clear();
      this.cancel(run, new ControlError('stopped', 'userStopped'));
    }
    return this.interruptAll(new ControlError('stopped', 'userStopped'), i18n.t('appCommon:computerControl.messages.stopped'));
  }

  /** The shell quits: nothing is published after. */
  stop(): Promise<void> {
    this.closed = true;
    if (this.needsWatch()) void this.watchInput(false);
    for (const run of this.runs.values()) this.cancel(run, new ControlError('stopped', 'userStopped'));
    return this.interruptAll(new ControlError('stopped', 'userStopped'), i18n.t('appCommon:computerControl.messages.closed'));
  }

  /** The user's own key, click or scroll: any act after needs a fresh observation and `USER_QUIET_MS` without input. While a
   *  run acts, the act at hand also stops and the observations end, and every other acting run's next act is
   *  `user_paused`. */
  private userIntervened(slight: boolean): void {
    const nudge = slight && !this.acting;
    this.inputRevision += 1;
    if (!nudge) this.takeoverRevision += 1;
    this.quietUntil = this.ports.now() + USER_QUIET_MS;
    const acted = [...this.runs.values()].filter((run) => run.acted);
    if (acted.length === 0) return;
    for (const run of acted) {
      if (this.acting?.run === run || run.intervened || (nudge && this.writer === run)) continue;
      run.intervened = true;
      this.ports.log(`computer control: user input marks the next act run=${run.id}`);
    }
    if (nudge) return;
    if (this.acting) this.ports.log(`computer control: user input stops the act at hand run=${this.acting.run.id}`);
    void this.interruptAll(new ControlError('user_paused', 'userTookInput'), i18n.t('appCommon:computerControl.messages.intervened'));
  }

  /** The user's own input: each collaboration request waits after it. A nudge only prolongs a wait. */
  private userWorks(nudge: boolean): void {
    for (const run of this.runs.values()) {
      if (run.live && !(nudge && run.aside === null) && this.stepAside(run)) this.ports.aside?.(run.id);
    }
  }

  /** `run` waits from now, or goes on waiting; whether the wait is a new one. `from`: when the user's work began. */
  private stepAside(run: Run, from = this.ports.now()): boolean {
    const now = this.ports.now(), going = run.aside !== null && now < run.aside.until ? run.aside : null;
    const since = going?.since ?? from;
    run.aside = { since, until: now + ASIDE_MS.wait,
      taken: going?.taken === true || now - since > ASIDE_MS.handover };
    return going === null;
  }

  /** `desktop_watch`: from its first one on, the user's input is watched for `run`. Answers once they are still; after an
   *  aside (`params.aside`) once that is over, `user_paused` when the work became theirs. */
  private async watch(run: Run, params: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    this.allowed('act', run);
    if (params.aside !== true) run.aside = run.typingSince = null;
    run.live = run.watched = true;
    if (!this.inputMonitorAvailable) await this.watchInput(true);
    if (params.aside !== true && await this.ports.focusSafe?.() === false) throw new ControlError('secure_input', 'secureInput');
    for (;;) {
      throwIfAborted(signal);
      this.allowed('act', run);
      if (!this.inputMonitorAvailable) throw new ControlError('input_monitor_unavailable', 'inputMonitor');
      if (run.aside?.taken === true) throw new ControlError('user_paused', 'userTookInput');
      const left = Math.max(this.quietUntil, run.aside?.until ?? 0) - this.ports.now();
      if (left <= 0) break;
      await this.ports.sleep(left, signal);
    }
    run.aside = null;
    run.intervened = false;
    return {};
  }

  /** One socket request, answered with `control.respond`. */
  async serve(conn: number, raw: unknown): Promise<void> {
    const generation = this.helperGeneration, request = decodeRequest(raw);
    let response: ControlResponse;
    if (request === null) response = errorResponse(asObject(raw)?.id ?? null, 'invalid_request', '请求缺少会话或方法');
    else if (['desktop_cancel', 'desktop_release', 'desktop_watch'].includes(request.method)) response = await this.handle(request);
    else if (this.executing >= EXECUTIONS) response = errorResponse(request.id, 'bridge_busy', '桌面工具繁忙，请先等待或取消当前任务');
    else {
      this.executing += 1;
      response = await this.handle(request);
      this.executing -= 1;
    }
    if (generation !== this.helperGeneration) return;
    const sent = await this.ports.helper.request('control.respond', { conn, response });
    if (!sent.ok) this.ports.log(`computer control: answer not sent code=${sent.error.code}`);
  }

  private handle({ id, method, sessionId, startedAt, params }: ControlRequest): Promise<ControlResponse> {
    // Frequent tool discovery needs only two local switches. It must not start a
    // control run, inspect permissions or wait behind an ongoing action.
    if (method === 'desktop_status' && params.switches_only === true) {
      const on = this.ports.enabled();
      return Promise.resolve(okResponse(id, { enabled: on.act, reading: on.read }));
    }
    let run = this.runs.get(sessionId);
    if (method === 'desktop_cancel') {
      // The interruption is at once; the cleanup waits for the request in flight.
      if (run !== undefined) {
        const cancelled = run;
        this.cancel(cancelled, new ControlError('stopped', 'actionStopped'));
        void this.enqueue(() => {
          this.dropObservations((o) => o.run === cancelled);
          cancelled.windows.clear();
          this.publish('paused', i18n.t('appMain:control.cancelled'));
        });
      }
      return Promise.resolve(okResponse(id, { cancelled: run !== undefined, cleanup_pending: run !== undefined }));
    }
    if (method === 'desktop_release') {
      if (run === undefined) return Promise.resolve(okResponse(id, { released: false }));
      return this.release(run).then(() => okResponse(id, { released: true }));
    }
    if (run === undefined) {
      run = { id: sessionId, cancel: new AbortController(), stopped: startedAt !== null && startedAt <= this.stoppedAt,
        watched: false, acted: false, intervened: false, windows: new Set(), live: false, aside: null, typingSince: null };
      this.runs.set(sessionId, run);
    }
    const asked = run, { signal } = run.cancel, answer = () => this.answer(id, method, params, asked, signal);
    // `desktop_watch` waits for the user, not for the request at hand.
    return method === 'desktop_watch' ? answer() : this.enqueue(answer);
  }

  private async answer(id: unknown, method: string, params: Record<string, unknown>, run: Run, signal: AbortSignal): Promise<ControlResponse> {
    if (method === 'desktop_act' || method === 'desktop_input') this.actSent = false;
    // What the user does to a live act, or keeps it from by typing in this app, she steps aside for too.
    const yields = (from?: number) => { if (run.live && run.aside === null) this.stepAside(run, from); };
    try {
      if (method === 'desktop_watch') return okResponse(id, await this.watch(run, params, signal));
      if (method === 'desktop_status') return okResponse(id, await this.status(run, params));
      if (!['desktop_observe', 'desktop_act', 'desktop_input'].includes(method)) throw new ControlError('unknown_method', 'unknownMethod');
      this.allowed(method === 'desktop_observe' ? 'read' : 'act', run);
      if (run.aside !== null) throw new ControlError('user_paused', 'userTookInput');
      if (method === 'desktop_observe') return okResponse(id, await this.observe(run, params, signal));
      const done = await (method === 'desktop_input' ? this.input(run, params.step as C12ControlStep, signal) : this.act(run, params, signal));
      if (done.user_acted === true) yields();
      return okResponse(id, done);
    } catch (e) {
      if (e instanceof ControlError) {
        if (!['user_paused', 'pointer_moved', 'user_typing'].includes(e.code)) this.publish('failed', e.shown());
        if (e.code === 'user_typing') yields(run.typingSince ??= this.ports.now());
        if (e.code === 'user_paused') yields();
        // Only this host's own refusal before control.act, or the helper's before a press, proves that no input began.
        const undone = method !== 'desktop_observe' && !this.actSent && (e.helperCode === null || BEFORE_PRESS.includes(e.helperCode));
        return { id, error: { code: e.code, message: e.message, ...(undone && { dispatched: false as const }) } };
      }
      this.ports.log(`computer control: ${String(e)}`);
      this.publish('failed', i18n.t('appMain:control.failed'));
      return errorResponse(id, 'native_error', '桌面工具未能完成');
    }
  }

  private async status(run: Run, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const on = this.ports.enabled();
    if (!on.read) {
      this.dropObservations();
      this.publish('disabled', i18n.t('appCommon:computerControl.messages.disabled'));
    }
    const grants = await this.ports.helper.request('permissions.status', { kinds: ['accessibility', 'screenRecording'] });
    // notApplicable: the platform has no such permission (Windows).
    const given = (kind: 'accessibility' | 'screenRecording') => grants.ok && ['granted', 'notApplicable'].includes(grants.result[kind] ?? '');
    const status: Record<string, unknown> = {
      enabled: on.act, reading: on.read, ax_trusted: given('accessibility'), screen_capture: given('screenRecording'), stopped: run.stopped,
      input_monitor_ready: this.inputMonitorAvailable, driver: DRIVER, actions: [...ACTIONS],
    };
    const target = asObject(params.target);
    if (on.read && target) status.windows = await this.statusTargets(target);
    return status;
  }

  /** One app's windows the rules let through, ids and geometry only, at most 32. A window the user cannot tell from another
   *  says so (`same_title`), and the other is listed too when it is of another process of the app. */
  private async statusTargets(raw: Record<string, unknown>): Promise<Record<string, unknown>[]> {
    const { app, windows, secureInput, state } = await this.appWindows(raw);
    const allowed = async (of: RunningApp, w: RawWindow) => await this.refusal(of, w, secureInput, state) === null;
    const mine: RawWindow[] = [];
    for (const w of windows) if (await allowed(app, w)) mine.push(w);
    const listed = await this.listed(mine.map((w) => w.windowId));
    const others = mine.flatMap((w) => lookalikes(listed, w.windowId)).filter((w) => w.pid !== app.pid);
    // Another process's window is judged by its own app, as a read of it would be.
    const running = others.length > 0 ? decodeApps(await this.call('apps.running', {})) : [];
    const elsewhere: RawWindow[] = [];
    for (const w of others) {
      const of = running.find((a) => a.pid === w.pid);
      if (of !== undefined && await allowed(of, w)) elsewhere.push(w);
    }
    const shown = [...new Map([...mine, ...elsewhere].map((w) => [w.windowId, w])).values()].slice(0, 32);
    const same = new Set(shown.filter((w) => lookalikes(listed, w.windowId).length > 0).map((w) => w.windowId));
    return shown.map((w) => ({ window_id: w.windowId, pid: w.pid, bundle_id: app.appId, bounds: w.bounds,
      ...(same.has(w.windowId) && { same_title: true }) }));
  }

  /** Every window on screen of the processes of `windowIds` and of their apps' other processes, titled, without this shell's
   *  own: no other app's titles are read. A window without an app id is kept with its process. */
  private async listed(windowIds: readonly number[], signal?: AbortSignal): Promise<RawWindow[]> {
    const own = this.ports.ownPids();
    const all = decodeWindows(await this.call('windows.list', { layer0_only: true }, signal)).filter((w) => !own.includes(w.pid));
    const targets = all.filter((w) => windowIds.includes(w.windowId));
    const apps = new Set(targets.filter((w) => w.appId !== null).map((w) => w.appId));
    const pids = [...new Set([...targets, ...all.filter((w) => apps.has(w.appId))].map((w) => w.pid))];
    const titled: RawWindow[] = [];
    for (const pid of pids) {
      titled.push(...decodeWindows(await this.call('windows.list', { pid, layer0_only: true, include_titles: true }, signal))
        .filter((w) => w.pid === pid));
    }
    return titled;
  }

  /** The one running app `raw` names and its layer-0 windows, with what controlRefusal judges besides the window; throws
   *  the app's refusal. */
  private async appWindows(raw: Record<string, unknown>, signal?: AbortSignal) {
    const pid = raw.pid as number | undefined ?? null, bundle = raw.bundle_id as string | undefined ?? null;
    const list = (pid: number) => this.call('windows.list', { pid, layer0_only: true, include_titles: true }, signal);
    // Handle rejection at launch, but only raise it if all earlier checks pass.
    const speculative = <T>(read: Promise<T>) => read.then(value => ({ value }), (error: unknown) => ({ error }));
    const running = this.call('apps.running', pid === null ? {} : { pid }, signal);
    const sample = speculative(sampleKnown(() => this.ports.helper.request('attention.sample', { signals_only: true, include_media: false }, signal)));
    const listing = pid === null ? null : speculative(list(pid));
    const apps = decodeApps(await running);
    const signals = await sample;
    if ('error' in signals) throw signals.error;
    throwIfAborted(signal);
    const r = signals.value, secureInput = !r.ok || r.result.secure_input !== false;
    const state: ControlReadState = { purpose: 'control', rules: this.ports.blacklist(), ownPids: this.ports.ownPids(),
      readPlugin: this.ports.enabled().read, screenOff: r.ok && r.result.locked };
    const app = chooseApp(apps, pid, bundle, state.ownPids);
    const refusal = controlRefusal(app, null, secureInput, state);
    if (refusal) throw refusal;
    const listed = await (listing ?? speculative(list(app.pid)));
    throwIfAborted(signal);
    if ('error' in listed) throw listed.error;
    const windows = decodeWindows(listed.value).filter(w => w.pid === app.pid);
    return { app, windows, secureInput, state };
  }

  /** controlRefusal for `w`, whose page is asked for now. */
  private async refusal(app: RunningApp, w: RawWindow, secureInput: boolean, state: ControlReadState, signal?: AbortSignal): Promise<ControlError | null> {
    const tab = await windowTab(this.ports.helper, app, w.windowId, signal);
    throwIfAborted(signal);
    return controlRefusal(app, { title: w.title, tab }, secureInput, state);
  }

  /** The one running app and its one visible window the request names, or why not. Every
   *  observe, act and verify passes controlRefusal here. */
  private async resolve(raw: Record<string, unknown>, signal: AbortSignal): Promise<{ target: ControlTarget; app: RunningApp }> {
    const { app, windows, secureInput, state } = await this.appWindows(raw, signal);
    const candidates = windows.filter((w) => raw.window_id === undefined || w.windowId === raw.window_id);
    if (candidates.length !== 1) throw new ControlError('target_ambiguous', 'windowAmbiguous');
    const w = candidates[0];
    const refusal = await this.refusal(app, w, secureInput, state, signal);
    if (refusal) throw refusal;
    this.names.set(app.pid, app.name);
    return { target: { bundleId: app.appId, pid: app.pid, windowId: w.windowId, launchedAt: app.launchedAt, frame: w.bounds }, app };
  }

  private async current(target: ControlTarget, signal: AbortSignal): Promise<ControlTarget> {
    const fresh = await this.resolve({ pid: target.pid, window_id: target.windowId }, signal);
    if (!sameTarget(fresh.target, target)) throw new ControlError('target_changed', 'targetChangedGeometry');
    return fresh.target;
  }

  /** The plug-in a request needs is on and its run is not stopped. */
  private allowed(need: 'read' | 'act', run: Run): void {
    const on = this.ports.enabled();
    if (need === 'act' && !on.act) throw new ControlError('disabled', 'actOff');
    if (!on.read) throw new ControlError('disabled', 'readOff');
    if (run.stopped) throw new ControlError('stopped', 'userStopped');
  }

  /** `allowed`, and for an act the user's input watched, so that the user's own input stops it. A run that may act asks
   *  for the watch at its first read: input before its first act counts against the snapshot it acts on. `watch`: a read
   *  that asks for the watch though its run may not act (agentd waiting for the user's own step). */
  private async require(need: 'read' | 'act', run: Run, target: ControlTarget, watch = false): Promise<void> {
    this.allowed(need, run);
    this.target = target;
    if (need !== 'act') {
      if ((watch || this.ports.enabled().act) && !run.watched) {
        run.watched = true;
        if (!this.inputMonitorAvailable) await this.watchInput(true);
      }
      return;
    }
    run.acted = true;
    if (!this.inputMonitorAvailable) {
      await this.watchInput(true);
      if (!this.inputMonitorAvailable) throw new ControlError('input_monitor_unavailable', 'inputMonitor');
    }
  }

  private async waitForQuiet(takeover: number, signal: AbortSignal) {
    while (this.ports.now() < this.quietUntil) {
      await this.ports.sleep(Math.max(0, this.quietUntil - this.ports.now()), signal);
      throwIfAborted(signal);
      if (takeover !== this.takeoverRevision) throw new ControlError('user_paused', 'userTookInput');
    }
  }

  private async observe(run: Run, params: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    const asked = params.target as Record<string, unknown>, named = asked.window_id !== undefined;
    const { target, app } = await this.resolve(asked, signal);
    if (!named && !run.windows.has(target.windowId)) {
      const listed = await this.listed([target.windowId], signal);
      if (listed.filter((w) => w.windowId === target.windowId).length !== 1 || lookalikes(listed, target.windowId).length > 0) {
        throw new ControlError('target_ambiguous', 'windowAmbiguous');
      }
    }
    await this.require('read', run, target, params.watch_input === true);
    const text = params.include_text === true, image = params.include_image === true;
    // The user's inputs counted before the read, so that one during it shows at the next.
    const inputs = this.inputMonitorAvailable ? (params.streaming === true ? this.takeoverRevision : this.inputRevision) : null;
    if (params.streaming === true && inputs !== null && this.ports.now() < this.quietUntil) {
      // Opening an approved turn just after the panel click can otherwise reject the approval itself.
      // Wait before obtaining a snapshot, never delay and then reuse an old one.
      await this.waitForQuiet(inputs, signal);
    }
    this.publish('observing', i18n.t('appMain:control.observing'));
    const previous = params.fresh === true ? undefined : this.previousSnapshot(run, target, text);
    // An app just launched may not answer AX yet (the helper's `ax_timeout`): it is read once more.
    const begin = this.inputRevision;
    let retryWait: number | undefined;
    let result = await this.read(run, target, text, image, previous, signal, params.streaming === true).catch(async (e: unknown) => {
      if (!(e instanceof ControlError && e.helperCode === 'ax_timeout')) throw e;
      const retry = performance.now();
      await this.ports.sleep(AX_RETRY_MS, signal);
      retryWait = performance.now() - retry;
      return this.read(run, target, text, image, previous, signal, params.streaming === true);
    });
    if (params.streaming === true && inputs !== null) {
      if (begin !== this.inputRevision && inputs === this.takeoverRevision) {
        await this.waitForQuiet(inputs, signal);
        result = await this.read(run, target, text, image, undefined, signal, true);
      }
      if (inputs !== this.takeoverRevision) throw new ControlError('user_paused', 'userTookInput');
    }
    this.publish('ready', i18n.t('appMain:control.observed', { count: result.elements.length }));
    if (params.streaming === true && retryWait !== undefined) result.ax_retry_wait_ms = retryWait;
    // agentd checks a bundle_id it asked for against these as chooseApp matches it.
    return { ...result, user_inputs: inputs, app_names: [app.exe, app.name].filter((n) => n !== null) };
  }

  /** One `control.observe` of `target`, a diff against `previous` when the helper still has it; it is the run's live
   *  observation of that window after. */
  private async read(run: Run, target: ControlTarget, text: boolean, image: boolean, previous: string | undefined,
    signal: AbortSignal, streaming = false): Promise<Read> {
    const input = this.inputMonitorAvailable ? this.inputRevision : null, takeover = this.takeoverRevision;
    let crop = image ? await this.ports.sharedCrop?.(target) : null;
    // A window the user is sharing now needs no other consent for its picture.
    const pictured = () => image && (!!crop || this.ports.enabled().images);
    throwIfAborted(signal);
    const r = await this.call('control.observe', { pid: target.pid, window_id: target.windowId, lifetime_ms: SNAPSHOT_MS,
      include_text: text, include_image: pictured() && !crop, ...(previous !== undefined && { previous }),
      ...(text && streaming && { selection_range: true }) }, signal);
    // A share stopped or paused during the walk no longer vouches for the window's picture: cut it again from the share now.
    const cropped = !!crop, first = crop;
    // A partial or unknown tree cannot vouch for a picture, a shared crop's included.
    let sensitive = r.image_sensitive !== false;
    if (crop) crop = await this.ports.sharedCrop?.(target);
    if (crop && crop !== first) {
      // The window changed during the walk: what is in the new cut is walked again.
      const again = await this.call('control.observe', { pid: target.pid, window_id: target.windowId, lifetime_ms: SNAPSHOT_MS,
        include_text: false, include_image: false }, signal);
      sensitive ||= again.image_sensitive !== false;
    }
    const current = await this.current(target, signal);
    if ((crop || streaming) && !sameFrame(current, target)) throw new ControlError('target_changed', 'targetChangedGeometry');
    await this.require('read', run, target);
    // Nothing is awaited after this: a share stopped until here gives no picture.
    if (crop && !await this.ports.sharedCrop?.(target)) crop = null;
    throwIfAborted(signal);
    const shown = pictured();
    this.dropObservations((o) => o.run === run && sameTarget(o.target, target));
    this.observed.set(r.snapshot_id, { run, target, checked: current, at: this.ports.now(), elements: new Set(r.elements.map((e) => e.element_id)), text, input,
      takeover, streaming, focused: r.focused });
    const result: Read = { snapshot_id: r.snapshot_id, target: targetJSON(target), ...observedTree(r, text), elements: observedElements(r),
      expires_in_s: SNAPSHOT_MS / 1000 };
    if (streaming) {
      const { ax_startup_ms, ax_tree_ms, selection_start, selection_length } = r;
      Object.assign(result, { ax_startup_ms, ax_tree_ms }, text && { selection_start, selection_length });
    }
    const picture = crop ? { format: 'png', data: crop } : r.image;
    // The helper took no picture of its own when the first cut held.
    if (image && (!shown || (cropped && !crop))) result.image_withheld = 'screenshots_off';
    else if (shown && sensitive) result.image_withheld = 'secure_input';
    else if (shown && picture) {
      result.image = { mime_type: picture.format === 'jpeg' ? 'image/jpeg' : 'image/png', data: picture.data };
    }
    return result;
  }

  /** This run's last snapshot of `target` while it is still valid and was read with text as this read is (a diff would
   *  carry the lines it removed), for the helper to answer with a diff. */
  private previousSnapshot(run: Run, target: ControlTarget, text: boolean): string | undefined {
    return [...this.observed].find(([, o]) => o.run === run && o.text === text && sameTarget(o.target, target)
      && this.ports.now() - o.at < SNAPSHOT_MS)?.[0];
  }

  /** The observation `params` names, once its window is there still and acting on it is allowed. */
  private async valid(run: Run, params: Record<string, unknown>, signal: AbortSignal) {
    const id = params.snapshot_id as string, look = this.observed.get(id);
    if (look === undefined) throw new ControlError('stale_snapshot', 'windowStale');
    const freshTarget = await this.current(look.target, signal);
    await this.require('act', run, look.target);
    if (look.run !== run || !this.observed.has(id)) throw new ControlError('stale_snapshot', 'observationInvalid');
    if (this.ports.now() - look.at >= SNAPSHOT_MS) throw new ControlError('stale_snapshot', 'observationStale');
    return { id, ...look, freshTarget };
  }

  private async act(run: Run, params: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    const received = this.ports.now();
    if (this.writer && this.writer !== run) throw new ControlError('desktop_busy', 'desktopBusy');
    if (run.intervened) {
      run.intervened = false;
      throw new ControlError('user_paused', 'userTookInput');
    }
    const { id, target, elements, text, input, takeover, freshTarget, streaming, focused } = await this.valid(run, params, signal);
    const action = params.action as string, atPoint = POINT_ACTIONS.includes(action);
    if ((streaming || atPoint) && !sameFrame(freshTarget, target)) {
      throw new ControlError('target_changed', 'targetMoved');
    }
    this.publish('executing', i18n.t('appMain:control.executing', { action }));
    const helperParams = actParams(id, action, params, target.frame, elements.has(params.element_id as string));
    // Input while nobody watched was never counted: such a look cannot show that the user did nothing since.
    if (input === null) throw new ControlError('stale_snapshot', 'observationInvalid');
    let before: string | undefined = id;
    // The read an own-typing wait took is this host's alone: no later diff of the caller's may start from it.
    const dropOwnRead = () => {
      if (before !== id) this.dropObservations((o) => o.run === run && sameTarget(o.target, target));
    };
    // Every act but `select` needs the keyboard focus or the pointer, or brings the target window to the front: none goes while
    // the user types in this app's own windows.
    const userTyping = () => action !== 'select' && (this.ports.panelFocused() || this.ports.now() < this.ownKeyQuietUntil);
    if (userTyping()) {
      // A position read before a wait may no longer hold what it held: a pointer step does not wait.
      if (atPoint) throw new ControlError('user_typing', 'userTookInput');
      const deadline = this.ports.now() + USER_TYPING_WAIT_MS;
      await this.whileUserTypes(streaming, deadline, signal);
      before = undefined;
      try {
        helperParams.snapshot_id = await this.afterOwnTyping(run, target, text, streaming, id, helperParams.element_id, focused,
          deadline, signal);
      } catch (e) {
        dropOwnRead();
        throw e;
      }
    }
    if (streaming) {
      // Held keys can turn a plain click or Save into another operation. Inspect them only at
      // the native input boundary. No key state is retained or attached to the shared picture.
      if (await this.modifiersHeld(signal)) throw new ControlError('user_paused', 'userTookInput');
    }
    if (this.inputRevision !== input || this.ports.now() < this.quietUntil) {
      if (streaming && this.inputRevision !== input && this.takeoverRevision === takeover) {
        // This code is exclusively a pre-dispatch rejection. Never translate an in-flight interruption to it.
        this.dropObservations(o => o.run === run);
        // The nudge was this act's: it is answered here, not again at the retry.
        run.intervened = false;
        throw new ControlError('pointer_moved', 'userTookInput');
      }
      run.intervened = false;
      this.ports.log(`computer control: user input pauses this act run=${run.id}`);
      throw new ControlError('user_paused', 'userTookInput');
    }
    // The waits and reads above end here: nothing goes out after the switch went off, past agentd's wait, or into the bar.
    try {
      this.allowed('act', run);
      if (!this.inputMonitorAvailable) throw new ControlError('input_monitor_unavailable', 'inputMonitor');
      throwIfAborted(signal);
      if (userTyping()) throw new ControlError('user_typing', 'userTookInput');
      // Too late without any input of the user: the code is the same for agentd, the text must not blame the user.
      if (this.ports.now() - received > ACT_SEND_MS) throw new ControlError('user_typing', 'actTooLate');
    } catch (e) {
      dropOwnRead();
      throw e;
    }
    const actionId = this.ports.newId();
    if (streaming) {
      this.writer = run;
      // With it the helper refuses a window that is not in front.
      if (!this.ports.behind?.(target)) helperParams.streaming = true;
    }
    // Retire the grant before entering native code. A reply lost in transit never makes it reusable.
    if (streaming) this.dropObservations(o => o.run === run);
    const acting = this.acting = { run, abort: new AbortController() };
    const stop = AbortSignal.any([signal, acting.abort.signal]);
    // A desktop mutation invalidates every old reference of the acting run and every run's to this window; the
    // settled read is the next one.
    const mutated = (o: Look) => o.run === run || sameTarget(o.target, target);
    try {
      this.actSent = true;
      run.typingSince = null;
      const notifyInput = streaming || run.live ? this.ports.input : undefined;
      notifyInput?.('sending');
      const r = await this.call('control.act', helperParams, stop).catch((e: unknown) => {
        notifyInput?.('refused');
        // Only the helper's own refusal says nothing was done; after a timeout, an exit or an interruption the action may have run.
        if (e instanceof ControlError && ['native_error', 'stopped', 'user_paused'].includes(e.code)) this.dropObservations(mutated);
        if (e instanceof ControlError && PRESSES.includes(action) && BEFORE_PRESS.includes(e.helperCode ?? '')) this.actSent = false;
        // The user clicked the bar while the act was on its way.
        if (e instanceof ControlError && e.helperCode === 'foreground_required' && this.ports.panelFocused()) {
          this.actSent = false;
          throw new ControlError('user_typing', 'userTookInput');
        }
        if (e instanceof ControlError && action === 'key' && ['action_refused', 'own_shortcut'].includes(e.helperCode ?? '')) {
          throw new ControlError(e.code, 'keyRefused', {}, e.helperCode, e.detail);
        }
        if (e instanceof ControlError && action === 'select' && e.code === 'unsupported') {
          throw new ControlError(e.code, 'selectUnsupported', {}, e.helperCode, e.detail);
        }
        throw e;
      });
      notifyInput?.('sent');
      const inputAt = Date.now() / 1000;
      run.windows.add(target.windowId);
      this.dropObservations(mutated);
      // A diff can be a blinking caret or a clock. Only the helper's readback can confirm an effect.
      const verified = r.effect === 'confirmed', said = verified ? i18n.t('appMain:control.actConfirmed') : i18n.t('appMain:control.actSent');
      this.publish('verifying', said);
      const done = { action_id: actionId, target: targetJSON(target), effect: r.effect, verified };
      try {
        // Live input consumes a new whole snapshot immediately. The engine waits for another frame
        // only if a requested effect is still pending, outside the native input queue.
        const settled = streaming ? await this.read(run, target, text, false, undefined, stop, true)
          : await this.settle(run, freshTarget, text, before, stop);
        this.publish(verified ? 'completed' : 'ready', said);
        return { ...done, ...settled,
          ...(streaming && { input_at: inputAt, user_inputs: this.takeoverRevision, user_acted: input !== this.inputRevision }) };
      } catch (e) {
        // The action ran; the user's own input only cut the wait short, and its interruption drops the reads.
        if (e instanceof ControlError && e.code === 'user_paused') return { ...done, user_acted: true };
        if (streaming && e instanceof ControlError && !stop.aborted) {
          // The helper accepted the input. Losing the subsequent observation, or the window it reads (an OK that closed its
          // dialog), must not erase that fact or yield another actionable snapshot. The caller can only report what it already knows.
          this.publish('ready', said);
          return { ...done, readback_pending: true };
        }
        throw e;
      }
    } finally {
      this.acting = null;
    }
  }

  /** `desktop_input`: one step of a collaboration's hand at global screen points, sent system-wide. No window is chosen, looked
   *  at or read back; the picture that follows shows what came of it. */
  private async input(run: Run, step: C12ControlStep, signal: AbortSignal): Promise<Record<string, unknown>> {
    run.live = run.acted = true;
    if (!this.inputMonitorAvailable) await this.watchInput(true);
    if (!this.inputMonitorAvailable) throw new ControlError('input_monitor_unavailable', 'inputMonitor');
    const typed = step.kind === 'key' || step.kind === 'text', deadline = this.ports.now() + BAR_WAIT_MS;
    while (typed && this.ports.panelFocused()) {
      if (this.ports.now() >= deadline) throw new ControlError('user_typing', 'userTookInput');
      await this.ports.sleep(BAR_STEP_MS, signal);
      throwIfAborted(signal);
    }
    const { refused, menu } = await this.inputBlocked(typed ? null : step.points ?? [[step.x!, step.y!]], signal);
    if (refused) throw refused;
    // The waits and reads above end here.
    throwIfAborted(signal);
    this.allowed('act', run);
    if (run.aside !== null) throw new ControlError('user_paused', 'userTookInput');
    this.target = null;
    this.publish('executing', i18n.t('appMain:control.executing', { action: step.kind }));
    const acting = this.acting = { run, abort: new AbortController() };
    this.actSent = true;
    run.typingSince = null;
    this.ports.input?.('sending');
    try {
      const r = await this.ports.helper.request('control.input', { step, own_pids: [...this.ports.ownPids()] }, AbortSignal.any([signal, acting.abort.signal]))
        .catch((e: unknown) => {
          this.ports.input?.('refused');
          throw e;
        });
      this.ports.input?.(r.ok ? 'sent' : 'refused');
      throwIfAborted(signal);
      const user = acting.abort.signal.reason as ControlError | undefined;
      if (user && user.code !== 'user_paused') throw user;
      if (!r.ok && !user) {
        this.ports.log(`computer control: control.input failed code=${r.error.code}`);
        throw helperFailure(r.error.code, r.error.message);
      }
      this.publish('ready', i18n.t('appMain:control.actSent'));
      return { input_at: r.ok ? r.result.at : null, menu, snapped: r.ok ? r.result.snapped : null, ...(user && { user_acted: true }) };
    } finally {
      this.acting = null;
    }
  }

  /** Why she may not touch one of `points`, or type (null): the topmost window there, or of all, that is not this app's is one
   *  the shared picture hides. `menu`: a menu or a drop-down list was open. */
  private async inputBlocked(points: readonly number[][] | null, signal: AbortSignal): Promise<{ refused: ControlError | null; menu: boolean }> {
    // Listed anew for each step: the one before may have opened a window or brought another to the front.
    const [result, sample] = await Promise.all([this.call('windows.list', { include_titles: true }, signal),
      points === null ? this.call('attention.sample', { include_media: false, guard_focus: true }, signal) : null]);
    if (sample?.locked) return { refused: new ControlError('screen_locked', 'screenLocked'), menu: false };
    if (sample !== null && (sample.secure_input === true || sample.focus_clear === false)) return { refused: new ControlError('secure_input', 'secureInput'), menu: false };
    const windows = decodeWindows(result).map((w, i) => ({ ...w, alpha: result.windows[i].alpha, layer: result.windows[i].layer }));
    const own = this.ports.ownPids();
    const state: ControlReadState = { purpose: 'control', rules: this.ports.blacklist(), ownPids: own, readPlugin: true, screenOff: false };
    const shown = windows.filter(({ pid, alpha }) => !own.includes(pid) && alpha !== 0);
    const menu = shown.some(({ layer }) => layer === MENU_LAYER);
    const touched = points?.map(([x, y]) => shown.find(({ bounds: b }) => x >= b.x && y >= b.y && x < b.x + b.width && y < b.y + b.height))
      ?? [shown.find(({ windowId }) => windowId === sample?.front?.window?.window_id) ?? shown.find(({ layer = 0 }) => layer === 0)];
    for (const w of touched) {
      if (w === undefined) continue;
      const page = windows[pageOwner(windows, windows.indexOf(w))], key = `${page.windowId} ${page.title}`, now = this.ports.now();
      let known = this.tabs.get(key);
      if (known === undefined || now - known.at >= TAB_MS) {
        known = { at: now, tab: await windowTab(this.ports.helper, page, page.windowId, signal) };
        this.tabs.clear();
        this.tabs.set(key, known);
      }
      const refused = controlRefusal({ pid: w.pid, name: w.appName, appId: w.appId ?? '', exe: w.exe ?? null, launchedAt: 0, regular: true },
        { title: page.title, tab: known.tab }, false, state);
      if (refused) return { refused, menu };
    }
    return { refused: null, menu };
  }

  /** Until the collaboration bar gives the focus back, `USER_QUIET_MS` passed without an own key and, for a live act, no
   *  modifier is held; `user_typing` after `USER_TYPING_WAIT_MS`. */
  private async whileUserTypes(streaming: boolean, deadline: number, signal: AbortSignal): Promise<void> {
    for (;;) {
      if (!this.ports.panelFocused() && this.ports.now() >= this.ownKeyQuietUntil) {
        if (!streaming) return;
        if (!await this.modifiersHeld(signal)) return;
      }
      const left = deadline - this.ports.now();
      if (left <= 0) throw new ControlError('user_typing', 'userTookInput');
      await this.ports.sleep(Math.min(SETTLE_STEP_MS, left), signal);
      throwIfAborted(signal);
    }
  }

  /** A typed act after the user's keys in this app's own windows: `USER_QUIET_MS` without such a key, then the window
   *  read again against the act's snapshot (`acted`), and the act goes on that read only while the window is unchanged since
   *  (element ids are line numbers), it still has `element`, the control focused when the act was read (`focused`) is still
   *  the focused one, and the keyboard focus is in the controlled app. The fresh snapshot id. */
  private async afterOwnTyping(run: Run, target: ControlTarget, text: boolean, streaming: boolean, acted: string,
    element: unknown, focused: unknown, deadline: number, signal: AbortSignal): Promise<string> {
    while (this.ports.now() < this.ownKeyQuietUntil) {
      if (this.ownKeyQuietUntil > deadline) throw new ControlError('user_typing', 'userTookInput');
      await this.ports.sleep(Math.max(0, this.ownKeyQuietUntil - this.ports.now()), signal);
      throwIfAborted(signal);
    }
    const fresh = await this.read(run, target, text, false, acted, signal, streaming);
    if (fresh.mode !== 'diff' || fresh.tree !== '') throw new ControlError('stale_snapshot', 'windowStale');
    if (element !== undefined && !fresh.elements.some((e) => e.element_id === element)) {
      throw new ControlError('element_required', 'elementGone');
    }
    if (fresh.focused !== focused) throw new ControlError('stale_snapshot', 'windowStale');
    const focus = await this.call('ax.focused', {}, signal);
    // Without app_pid (Windows) the focus's own pid tells the app.
    const pid = focus.app_pid !== undefined ? focus.app_pid : focus.focus?.pid;
    if (pid !== target.pid) throw new ControlError('foreground_required', 'foregroundRequired');
    return fresh.snapshot_id;
  }

  /** The window acted on, read against the snapshot acted on (`before`; whole without it) until it settles (`SETTLE_STEP_MS`
   *  and the limits beside it); the last read. A window gone is `target_changed`. */
  private async settle(run: Run, target: ControlTarget, text: boolean, before: string | undefined, signal: AbortSignal):
    Promise<Read> {
    const start = this.ports.now();
    let still = true;
    const read = async () => {
      const r = await this.read(run, target, text, false, before, signal).catch((e: unknown) => {
        if (e instanceof ControlError && e.code === 'target_ambiguous') throw new ControlError('target_changed', 'targetMoved');
        throw e;
      });
      const { checked } = this.observed.get(r.snapshot_id)!;
      still = sameFrame(checked, target);
      target = checked;
      return r;
    };
    // An app opening a menu or a dialog may not answer AX for a moment (the helper's `ax_timeout`): that read is waited
    // out as a busy window is.
    const attempt = (): Promise<{ read: Read | null; busy: ControlError | null }> => read().then(
      (r) => ({ read: r, busy: null }),
      (e: unknown) => {
        if (e instanceof ControlError && e.helperCode === 'ax_timeout') return { read: null, busy: e };
        throw e;
      });
    let got = await attempt();
    let last = got.read;
    for (;;) {
      const limit = got.read === null || showsBusy(last!.tree) ? SETTLE_BUSY_MAX_MS : SETTLE_MAX_MS;
      const wait = Math.min(SETTLE_STEP_MS, start + limit - this.ports.now());
      if (wait <= 0) {
        if (last === null) throw got.busy!;
        return last;
      }
      await this.ports.sleep(wait, signal);
      throwIfAborted(signal);
      got = await attempt();
      const next = got.read;
      if (next === null) continue;
      if (last !== null && still && sameRead(last, next) && !showsBusy(next.tree)) return next;
      last = next;
    }
  }

  /** Ends the observations `which` picks, all of them by default. */
  private dropObservations(which: (o: Look) => boolean = () => true): void {
    for (const [id, o] of this.observed) if (which(o)) this.observed.delete(id);
  }

  /** Every request `run` sent so far stops with `why` at its next step, the act at hand at once. */
  private cancel(run: Run, why: ControlError): void {
    if (this.writer === run) this.writer = null;
    run.cancel.abort(why);
    run.cancel = new AbortController();
  }

  /** Aborts the act at the helper with `why` at once; then, after the request in flight, drops the observations. */
  private interruptAll(why: ControlError, message: string): Promise<void> {
    this.writer = null;
    this.acting?.abort.abort(why);
    return this.enqueue(() => {
      this.dropObservations();
      this.publish('paused', message);
    });
  }

  /** The state after a run's work: what its last request came to, else ready. */
  private publishRest(): void {
    if (this.shown.phase === 'completed' || this.shown.phase === 'failed') this.publish(this.shown.phase, this.shown.action);
    else this.publish('ready', defaultAction());
  }

  /** The state of now, with the window last worked on. */
  private publish(phase: ComputerUsePhase, action: string): void {
    this.shown = { phase, action };
    if (this.closed) return;
    const t = this.target, name = t && this.names.get(t.pid);
    this.active = this.working() || WORKING_PHASES.includes(phase);
    this.events.send(this.computerUse);
    this.ports.onState({
      phase, active: this.active, targetApp: name ? displayText(name, 48) : null, action: displayText(action, 180),
    });
  }

  private enqueue<T>(fn: () => T | Promise<T>): Promise<T> {
    const run = this.tail.then(fn);
    this.tail = run.catch(() => {});
    return run;
  }

  /** A modifier key is held, or the helper does not say it is not. */
  private async modifiersHeld(signal: AbortSignal): Promise<boolean> {
    const keys = await this.call('input.modifiers', {}, signal);
    return (['shift', 'control', 'meta', 'alt'] as const).some(k => keys[k] !== false);
  }

  private async call<K extends HelperOp>(op: K, params: Record<string, unknown>, signal?: AbortSignal): Promise<HelperResults[K]> {
    throwIfAborted(signal);
    const r = await this.ports.helper.request(op, params, signal);
    // The helper may have acted before the cancel reached it; an interrupted request's success is not one.
    throwIfAborted(signal);
    if (r.ok) return r.result;
    this.ports.log(`computer control: ${op} failed code=${r.error.code}`);
    throw helperFailure(r.error.code, r.error.message);
  }

  /** Only the latest ask's answer counts. */
  private watchInput(on: boolean): Promise<void> {
    if (on && this.inputStarting !== null) return this.inputStarting;
    const asked = this.askInput(on);
    this.inputStarting = on ? asked : null;
    return asked;
  }

  private async askInput(on: boolean): Promise<void> {
    this.inputMonitorAvailable = false;
    for (const o of this.observed.values()) o.input = null;
    const ask = ++this.inputAsk;
    const r = await this.ports.helper.request('input.watch', { enabled: on }, undefined, 'control');
    if (!r.ok) this.ports.log(`computer control: ${on ? 'user input detection unavailable: ' : ''}input.watch failed code=${r.error.code}`);
    if (ask !== this.inputAsk) return;
    this.inputMonitorAvailable = on && r.ok;
    this.inputStarting = null;
  }

  private async listen(): Promise<void> {
    const r = await this.ports.helper.request('control.listen', { endpoint: this.ports.endpoint });
    if (!r.ok) this.ports.log(`computer control: control.listen failed code=${r.error.code}`);
    else rmSync(this.oldTokenPath(), { force: true });
  }

  /** Where versions that asked a password of their clients kept it. */
  private oldTokenPath(): string {
    const { endpoint } = this.ports;
    return endpoint.startsWith(PIPES) ? win32.join(windowsFolders(process.env).localAppData, 'Agentic Complex', 'run', `${endpoint.slice(PIPES.length)}.token`)
      : `${endpoint.slice(0, -5)}.token`;
  }
}
