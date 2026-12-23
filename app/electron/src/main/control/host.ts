// Computer control over the platform helper: agentd's desktop tools come in
// as `control.request` events from the endpoint `control.listen` made, the plug-ins and refusals are checked here
// (src/common/computer-control.ts), and only then does the helper observe, act or read. One request runs at a time; a Stop, a cancel or the user's own input interrupts at once and is cleaned up after it.
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { i18n } from '../../common/i18n.ts';
import { type BlacklistRules, type RawWindow, sampleKnown } from '../../common/attention.ts';
import {
  ACTIONS, actParams, chooseApp, type ComputerUseActivity, type ComputerUsePhase, type RunningApp,
  computerUseState, type ControlEnabled, ControlError, type ControlReadState, controlRefusal, type ControlRequest, type ControlResponse,
  controlScreen, ControlSnapshots, type ControlTarget, controlTokenPath,
  decodeApps, decodeRequest, defaultAction, displayState, DRIVER, errorResponse, helperFailure, initialActivity, lookalikes,
  MESSAGES, observedElements, observedTree, okResponse, PID_MAX, POINT_ACTIONS, requestedInteger, safeText, sameFrame, sameRead, sameTarget,
  SETTLE_BUSY_MAX_MS, SETTLE_MAX_MS, AX_RETRY_MS, SETTLE_STEP_MS, showsBusy, SNAPSHOT, targetJSON, USER_QUIET_MS, validSession, WINDOW_ID_MAX,
} from '../../common/computer-control.ts';
import type { HelperPort } from '../../common/push-to-talk.ts';
import { parseJson } from '../../common/json.ts';
import type { StreamEvent } from '../../common/page.ts';
import { PushSource } from '../../common/push.ts';
import { decodeWindows } from '../../common/screen-context.ts';
import { writeAtomic } from '../files.ts';
import { shellPlatform, windowsFolders } from '../platform/index.ts';
import { asObject, errorText } from '../../../../../protocol/ui-bridge/values.mts';
import type { HelperOp, HelperResults } from '../helper/ops.generated.ts';

export interface ControlPorts {
  /** `signal`'s abort sends C12 `cancel` for the request in flight; `watcher`: HelperSupervisor.request's. */
  helper: HelperPort;
  /** `control.listen`'s endpoint (common/agentd.ts `controlEndpoint`). */
  endpoint: string;
  sharedCrop?(target: ControlTarget): Promise<string | null>;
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
}

/** Concurrent executions: ordinary requests at once; cancel and release always get through. */
const EXECUTIONS = 4;
/** The acts both helpers send as keys to the keyboard focus, which they move to the controlled window first. */
const TYPED_ACTIONS: readonly string[] = ['key', 'insert_text'];
/** The acts that wait while the user types in this app's own windows and then go on a read taken after: the typed ones and
 *  the element ones, which bring the target window to the front. */
const WAITING_ACTIONS: readonly string[] = [...TYPED_ACTIONS, 'press', 'set_value', 'type'];
/** The acts that need the keyboard focus or the pointer, or bring the target window to the front: none goes while the user
 *  types in this app's own windows. */
const FOCUS_ACTIONS: readonly string[] = [...WAITING_ACTIONS, 'click', 'double_click', 'right_click', 'drag', 'scroll'];
/** Below agentd's 5 s wait for an act. */
const USER_TYPING_WAIT_MS = 2500;
/** Past this since the act came in, agentd's 5 s wait may have ended without it: it is not sent. */
const ACT_SEND_MS = 4500;
/** The phases of `computerUse.active` while no task that acted is going on. */
const WORKING_PHASES: readonly ComputerUsePhase[] = ['observing', 'executing', 'verifying'];
/** agentd's `agent_run` phases after which the run does nothing more: `waiting_user` goes on as another run. */
const RUN_ENDS: readonly unknown[] = ['completed', 'failed', 'cancelled', 'interrupted', 'waiting_user'];

/** An interrupted request ends with its interruption's refusal. */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason instanceof ControlError ? signal.reason : new ControlError('stopped', 'actionStopped');
}

export class ControlHost {
  /** `computerUse.onState`: protocol.ts `ComputerUseState` on every published state, none replayed. */
  readonly events = new PushSource('state', { replay: false });
  /** Each published state, for the stack card. */
  onState: (state: ComputerUseActivity) => void = () => {};
  private readonly ports: ControlPorts;
  private readonly snapshots = new ControlSnapshots();
  /** The live observations, one per session and window: by the helper's snapshot id, its session, its target, its element
   *  ids, whether it was read with text and the `inputRevision` its read began at, null when no input was watched since;
   *  `named`: agentd's observe named its window_id. */
  private readonly observed = new Map<string, { session: string; target: ControlTarget; elements: Set<string>; text: boolean;
    input: number | null; takeover: number; streaming: boolean; focused: unknown; heard: number; named?: boolean }>();
  /** Per session, aborted by its cancel or release and by a Stop: every request it sent before stops at its next step. */
  private readonly cancels = new Map<string, { controller: AbortController; pending: number }>();
  /** Sessions that observed, acted or verified since agentd last released them. */
  private readonly sessions = new Set<string>();
  /** Sessions that acted since agentd last released them: while there are any, the user's input is watched. */
  private readonly acted = new Set<string>();
  /** Sessions with a task that acted and is not over, and the windows it acted in. A task ends with its turn (`feed`), with
   *  agentd's release or cancel of the session, with a Stop, and when the helper or agentd goes. */
  private readonly tasks = new Map<string, Set<number>>();
  /** agentd's foreground runs going on, by run id, and the session each acts as. */
  private readonly runs = new Map<string, string>();
  /** Per session, the windows a refusal told it look the same as another since the user last spoke. agentd's release
   *  keeps them: the user's answer comes after the turn, or the idle release, ended. */
  private readonly told = new Map<string, Set<number>>();
  /** Per session, the windows `desktop_status` alone told it look the same since the user last spoke; agentd's release
   *  ends them, as no act of hers waited for the user's answer. */
  private readonly listedSame = new Map<string, Set<number>>();
  /** Per session, the windows it was told of before the user spoke (`feed`'s `turn_accepted`), with `heard` at that line. A
   *  session whose user lines the feed does not carry (an own session) never has any. agentd's release ends them: an
   *  answer holds for the turn it was given to. */
  private readonly answered = new Map<string, Map<number, number>>();
  /** Bumped by each user line on the feed: a read begun before the line that answered acts on no answer. */
  private heard = 0;
  /** A live turn keeps one writer across native reads. Other sessions may still inspect the screen. */
  private writer: string | null = null;
  /** Sessions a Stop ended: refused until agentd releases them or the user speaks to them again. */
  private readonly stopped = new Set<string>();
  /** Acting sessions the user's input came in on while no act of theirs was at hand: their next act is `user_paused`. */
  private readonly intervened = new Set<string>();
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
  /** Sessions whose read asked for the input watch on this helper. */
  private readonly watching = new Set<string>();
  private names = new Map<number, string | null>();
  private target: { target: ControlTarget; session: string } | null = null;
  private activity: ComputerUseActivity = initialActivity();
  private shown: { phase: ComputerUsePhase; action: string } = { phase: 'ready', action: defaultAction() };
  private closed = false;
  private executing = 0;
  private tail: Promise<unknown> = Promise.resolve();
  /** Bumped when the helper goes: a request of an earlier helper is never answered, its `conn` is the new helper's. */
  private helperGeneration = 0;
  /** Whether this host wrote the current token file (so we never unlink another running instance's). */
  private wroteToken = false;
  /** The act at hand, at the helper or while its window settles, and its session; every interruption aborts it with its own
   *  refusal. */
  private acting: { session: string; abort: AbortController } | null = null;
  /** The request at hand sent its `control.act`: a refusal after may follow an input that ran. */
  private actSent = false;

  constructor(ports: ControlPorts) {
    this.ports = ports;
  }

  /** What the stack card shows now. */
  get state(): ComputerUseActivity {
    return this.activity;
  }

  /** `computerUse.state`. */
  get computerUse(): ReturnType<typeof computerUseState> {
    return computerUseState(this.activity, this.ports.enabled());
  }

  /** The helper said hello (true) or went (false). A new helper has no endpoint and no snapshots. */
  helper(running: boolean): void {
    if (this.closed) return;
    if (running) {
      void this.listen();
      return;
    }
    this.inputMonitorAvailable = false;
    // The supervisor would ask the next helper for the watch with no session left to give it up; a read there asks again.
    if (this.watching.size > 0 || this.acted.size > 0) void this.watchInput(false);
    this.watching.clear();
    this.writer = null;
    this.helperGeneration += 1;
    this.unlinkToken();
    void this.enqueue(() => {
      this.dropObservations();
      this.endTasks();
    });
  }

  /** agentd started (true) or went (false). A new agentd has none of the old one's sessions. */
  agentd(running: boolean): void {
    if (this.closed || running) return;
    for (const session of [...this.cancels.keys()]) this.cancel(session, new ControlError('stopped', 'actionStopped'));
    if (this.watching.size > 0 || this.acted.size > 0) void this.watchInput(false);
    this.watching.clear();
    this.writer = null;
    this.sessions.clear();
    this.acted.clear();
    this.intervened.clear();
    this.stopped.clear();
    this.runs.clear();
    this.told.clear();
    this.listedSame.clear();
    this.answered.clear();
    void this.enqueue(() => {
      this.dropObservations();
      this.endTasks();
    });
  }

  /** agentd's `/feed`: a conversation's session has no task once its turn ended. agentd itself releases the session only
   *  minutes later. A side answer runs beside the turn in the same conversation, and its end is not the turn's. A run whose
   *  end the feed missed is forgotten at the release. The user's line (`turn_accepted`) lifts a Stop of its conversation's
   *  session and answers what it was told; a side line does neither, as the run it would reach goes on without it. */
  feed(e: StreamEvent): void {
    if (this.closed) return;
    if (e.event === 'turn_accepted') {
      const line = asObject(parseJson(e.data));
      if (typeof line?.line_id !== 'string' || line.side === true) return;
      const session = `character:${typeof line.conversation_id === 'string' && line.conversation_id !== '' ? line.conversation_id : line.line_id}`;
      this.heard += 1;
      const answered = new Map(this.answered.get(session));
      for (const id of [...this.told.get(session) ?? [], ...this.listedSame.get(session) ?? []]) answered.set(id, this.heard);
      this.answered.set(session, answered);
      this.told.delete(session);
      this.listedSame.delete(session);
      if (this.stopped.delete(session)) void this.enqueue(() => this.publishRest());
      return;
    }
    const run = e.event === 'agent_run' ? asObject(parseJson(e.data)) : null;
    if (typeof run?.run_id !== 'string' || run.work_kind !== 'foreground') return;
    const session = `character:${typeof run.conversation_id === 'string' ? run.conversation_id : run.run_id}`;
    if (!RUN_ENDS.includes(run.phase)) {
      this.runs.set(run.run_id, session);
      return;
    }
    this.runs.delete(run.run_id);
    if ([...this.runs.values()].includes(session)) return;
    void this.enqueue(() => {
      if (this.tasks.delete(session)) this.publishRest();
    });
  }

  /** A helper event: `control.request` is answered, `input.activity` is the user taking over unless it went to this app's
   *  own windows (`own`), where only a key counts: it holds the typed acts (`afterOwnTyping`). */
  event(name: string, data: Record<string, unknown>): void {
    if (this.closed) return;
    if (name === 'input.activity') {
      if (data.kind === 'mouse_up') return;
      if (data.own === true) {
        if (data.kind === 'key') this.ownKeyQuietUntil = Math.max(this.ownKeyQuietUntil, this.ports.now() + USER_QUIET_MS.key);
        return;
      }
      const nudge = data.kind === 'move' && data.motion === 'nudge';
      void this.userIntervened(data.kind === 'key' || data.kind === 'move' ? data.kind : 'click', nudge);
    } else if (name === 'control.request' && Number.isInteger(data.conn)) void this.serve(data.conn as number, data.request);
  }

  /** `computerUse.stop`: the act at hand is cancelled, and every session at work is refused until agentd releases it or the
   *  user speaks to it again. */
  stopControl(): Promise<void> {
    for (const session of this.sessions) this.stopped.add(session);
    this.tasks.clear();
    for (const session of [...this.cancels.keys()]) this.cancel(session, new ControlError('stopped', 'userStopped'));
    return this.interruptAll(new ControlError('stopped', 'userStopped'), MESSAGES.stopped);
  }

  /** The shell quits: nothing is published after. */
  stop(): Promise<void> {
    this.closed = true;
    this.unlinkToken();
    if (this.acted.size > 0 || this.watching.size > 0) void this.watchInput(false);
    for (const session of [...this.cancels.keys()]) this.cancel(session, new ControlError('stopped', 'userStopped'));
    return this.interruptAll(new ControlError('stopped', 'userStopped'), MESSAGES.closed);
  }

  /** The user's own key, click or scroll: any act after needs a fresh observation and `USER_QUIET_MS` without input. While a
   *  session acts, the act at hand also stops and the observations end, and every other acting session's next act is
   *  `user_paused`. */
  private userIntervened(kind: keyof typeof USER_QUIET_MS, slight: boolean): Promise<void> {
    const now = this.ports.now();
    const nudge = kind === 'move' && slight && !this.acting;
    this.inputRevision += 1;
    if (!nudge) this.takeoverRevision += 1;
    this.quietUntil = Math.max(this.quietUntil, now + USER_QUIET_MS[kind]);
    if (this.acted.size === 0) return Promise.resolve();
    for (const session of this.acted) {
      if (this.acting?.session === session || this.intervened.has(session) || (nudge && this.writer === session)) continue;
      this.intervened.add(session);
      this.ports.log(`computer control: user input marks the next act session=${session}`);
    }
    if (nudge) return Promise.resolve();
    if (this.acting && !this.acting.abort.signal.aborted) {
      this.ports.log(`computer control: user input stops the act at hand session=${this.acting.session}`);
    }
    return this.interruptAll(new ControlError('user_paused', 'userTookInput'), MESSAGES.intervened);
  }

  /** One socket request, answered with `control.respond`. */
  async serve(conn: number, raw: unknown): Promise<void> {
    const generation = this.helperGeneration;
    const request = decodeRequest(raw);
    let response: ControlResponse;
    if (request === null) response = errorResponse(null, 'invalid_request', '请求缺少会话或方法', false);
    else if (request.method === 'desktop_cancel' || request.method === 'desktop_release') response = await this.handle(request);
    else if (this.executing >= EXECUTIONS) response = errorResponse(request.id, 'bridge_busy', '桌面工具繁忙，请先等待或取消当前任务');
    else {
      this.executing += 1;
      try {
        response = await this.handle(request);
      } finally {
        this.executing -= 1;
      }
    }
    if (generation !== this.helperGeneration) return;
    const sent = await this.ports.helper.request('control.respond', { conn, response });
    if (!sent.ok) this.ports.log(`computer control: answer not sent code=${sent.error.code}`);
  }

  handle(request: ControlRequest): Promise<ControlResponse> {
    const { id, sessionId: session } = request;
    if (!validSession(session)) return Promise.resolve(errorResponse(id, 'invalid_request', '请求缺少会话或方法', false));
    // Frequent tool discovery needs only two local switches. It must not start a
    // control session, inspect permissions or wait behind an ongoing action.
    if (request.method === 'desktop_status' && request.params.switches_only === true) {
      const on = this.ports.enabled();
      return Promise.resolve(okResponse(id, { enabled: on.act, reading: on.read }));
    }
    if (request.method === 'desktop_cancel') {
      const known = this.sessions.has(session);
      this.cancel(session, new ControlError('stopped', 'actionStopped'));
      // The interruption is at once; the cleanup waits for the request in flight.
      if (known) {
        void this.enqueue(() => {
          this.dropObservations((o) => o.session === session);
          this.tasks.delete(session);
          this.publish('paused', i18n.t('appMain:control.cancelled'));
        });
      }
      return Promise.resolve(okResponse(id, { cancelled: known, cleanup_pending: known }));
    }
    if (request.method === 'desktop_release') {
      this.cancel(session, new ControlError('stopped', 'actionStopped'));
      return this.enqueue(async () => {
        const known = this.sessions.delete(session);
        if (this.writer === session) this.writer = null;
        this.stopped.delete(session);
        this.tasks.delete(session);
        this.answered.delete(session);
        this.listedSame.delete(session);
        for (const [run, of] of this.runs) if (of === session) this.runs.delete(run);
        this.intervened.delete(session);
        const watched = [this.acted.delete(session), this.watching.delete(session)].includes(true);
        if (watched && this.acted.size === 0 && this.watching.size === 0) await this.watchInput(false);
        if (!known) return okResponse(id, { released: false });
        this.dropObservations((o) => o.session === session);
        this.publishRest();
        return okResponse(id, { released: true });
      });
    }
    const cancelEntry = this.acquireCancel(session);
    const signal = cancelEntry.controller.signal;
    return this.enqueue(async () => {
      this.actSent = false;
      try {
        const method = request.method;
        if (method === null) throw new ControlError('invalid_request', 'invalidRequest');
        const params = request.params;
        if (method === 'desktop_status') return okResponse(id, await this.status(session, params));
        if (!['desktop_observe', 'desktop_act', 'desktop_verify'].includes(method)) throw new ControlError('unknown_method', 'unknownMethod');
        this.allowed(method === 'desktop_act' ? 'act' : 'read', session);
        if (method === 'desktop_observe') return okResponse(id, await this.observe(session, params, signal));
        if (method === 'desktop_act') return okResponse(id, await this.act(session, params, signal));
        return okResponse(id, await this.verify(session, params, signal));
      } catch (e) {
        if (e instanceof ControlError) {
          if (!['user_paused', 'pointer_moved', 'user_typing'].includes(e.code)) this.publish('failed', e.shown());
          const response = errorResponse(id, e.code, e.message, false);
          // Only this host's own refusal before control.act proves that no input began.
          if (request.method === 'desktop_act' && !this.actSent && e.helperCode === null) {
            (response.error as Record<string, unknown>).dispatched = false;
          }
          return response;
        }
        this.ports.log(`computer control: ${String(e)}`);
        this.publish('failed', i18n.t('appMain:control.failed'));
        return errorResponse(id, 'native_error', '桌面工具未能完成', false);
      } finally {
        this.releaseCancel(session, cancelEntry);
      }
    });
  }

  private async status(session: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const on = this.ports.enabled();
    if (!on.read) {
      this.dropObservations();
      this.publish('disabled', MESSAGES.disabled);
    }
    const system = await this.systemPermissions();
    const status: Record<string, unknown> = {
      enabled: on.act, reading: on.read, ax_trusted: system.ax, screen_capture: system.screen, stopped: this.stopped.has(session),
      input_monitor_ready: this.inputMonitorAvailable, driver: DRIVER, actions: [...ACTIONS],
    };
    const target = asObject(params.target);
    if (on.read && target) status.windows = await this.statusTargets(session, target);
    return status;
  }

  /** One app's windows the rules let through, ids and geometry only, at most 32. A window the user cannot tell from another
   *  says so (`same_title`), and the other is listed too when it is of another process of the app; an act in it still waits
   *  for the user's next line (`tellApart`). */
  private async statusTargets(session: string, raw: Record<string, unknown>): Promise<Record<string, unknown>[]> {
    if (requestedInteger(raw, 'pid', PID_MAX) === null && typeof raw.bundle_id !== 'string') throw new ControlError('target_required', 'targetRequired');
    const { app, windows, secureInput, state } = await this.appWindows(raw);
    const mine = windows.filter((w) => controlRefusal(app, w.title, secureInput, state) === null);
    const listed = await this.listed(mine.map((w) => w.windowId));
    const others = mine.flatMap((w) => lookalikes(listed, w.windowId)).filter((w) => w.pid !== app.pid);
    // Another process's window is judged by its own app, as a read of it would be.
    const running = others.length > 0 ? decodeApps(await this.call('apps.running', {})) : [];
    const elsewhere = others.filter((w) => {
      const of = running.find((a) => a.pid === w.pid);
      return of !== undefined && controlRefusal(of, w.title, secureInput, state) === null;
    });
    const shown = [...new Map([...mine, ...elsewhere].map((w) => [w.windowId, w])).values()].slice(0, 32);
    const same = new Set(shown.filter((w) => lookalikes(listed, w.windowId).length > 0).map((w) => w.windowId));
    // A look-alike the rules keep out of the list still waits for the same answer, as it did when it was listed.
    const hidden = others.filter((w) => !elsewhere.includes(w)).map((w) => w.windowId);
    this.listedSame.set(session, new Set([...this.listedSame.get(session) ?? [], ...same, ...hidden]));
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

  /** An act in a window the user cannot tell from another is refused, naming the others, so that she asks which one. It goes
   *  in a window her task already acts in, or on a read that `named` the window, begun after the user's line that came after
   *  she was told of them all (`heard`); a retry or `desktop_status` in the same turn does not answer. */
  private async tellApart(session: string, windowId: number, named: boolean, heard: number, signal: AbortSignal): Promise<void> {
    if (this.tasks.get(session)?.has(windowId)) return;
    const listed = await this.listed([windowId], signal);
    // Its look-alikes are unknown when the list has not got it, or has it more than once.
    if (listed.filter((w) => w.windowId === windowId).length !== 1) throw new ControlError('target_ambiguous', 'windowAmbiguous');
    const others = lookalikes(listed, windowId).map((w) => w.windowId), answered = this.answered.get(session);
    if (others.length === 0 || (named && [windowId, ...others].every((id) => (answered?.get(id) ?? Infinity) <= heard))) return;
    this.told.set(session, new Set([...this.told.get(session) ?? [], windowId, ...others]));
    throw new ControlError('target_ambiguous', 'windowLookalike', { windows: others.join(', ') });
  }

  /** The one running app `raw` names and its layer-0 windows, with what controlRefusal judges besides the window; throws
   *  the app's refusal. */
  private async appWindows(raw: Record<string, unknown>, signal?: AbortSignal) {
    const pid = requestedInteger(raw, 'pid', PID_MAX), bundle = typeof raw.bundle_id === 'string' ? raw.bundle_id : null;
    const apps = decodeApps(await this.call('apps.running', pid === null ? {} : { pid }, signal));
    const { secureInput, state } = await this.readState(signal);
    const app = chooseApp(apps, pid, bundle, this.ports.ownPids());
    const refusal = controlRefusal(app, undefined, secureInput, state);
    if (refusal) throw refusal;
    // Layer 0 only: system permission, login and password dialogs sit above it and are never a target.
    const windows = decodeWindows(await this.call('windows.list', { pid: app.pid, layer0_only: true, include_titles: true }, signal))
      .filter((w) => w.pid === app.pid);
    return { app, windows, secureInput, state };
  }

  /** What controlRefusal judges besides the window, now. */
  private async readState(signal?: AbortSignal): Promise<{ secureInput: boolean; state: ControlReadState }> {
    const screen = controlScreen(await sampleKnown(() => this.ports.helper.request('attention.sample', { signals_only: true, include_media: false }, signal)));
    throwIfAborted(signal);
    // observedTree redacts control's text whatever redact_sensitive says; this host is not given that setting.
    return { secureInput: screen.secureInput, state: { purpose: 'control', rules: this.ports.blacklist(), ownPids: this.ports.ownPids(),
      readPlugin: this.ports.enabled().read, screenOff: screen.locked, redact: true } };
  }

  /** The one running app and its one visible window the request names, or why not. Every
   *  observe, act and verify passes controlRefusal here. */
  private async resolve(raw: Record<string, unknown>, signal: AbortSignal): Promise<{ target: ControlTarget; app: RunningApp }> {
    const { app, windows, secureInput, state } = await this.appWindows(raw, signal);
    const requested = requestedInteger(raw, 'window_id', WINDOW_ID_MAX);
    const candidates = windows.filter((w) => requested === null || w.windowId === requested);
    if (candidates.length !== 1) throw new ControlError('target_ambiguous', 'windowAmbiguous');
    const w = candidates[0];
    const titled = controlRefusal(app, w.title, secureInput, state);
    if (titled) throw titled;
    this.names.set(app.pid, app.name);
    return { target: { bundleId: app.appId, pid: app.pid, windowId: w.windowId, launchedAt: app.launchedAt, frame: w.bounds }, app };
  }

  private async current(target: ControlTarget, signal: AbortSignal): Promise<ControlTarget> {
    const fresh = await this.resolve({ pid: target.pid, window_id: target.windowId }, signal);
    if (!sameTarget(fresh.target, target)) throw new ControlError('target_changed', 'targetChangedGeometry');
    return fresh.target;
  }

  /** The plug-in a request needs is on and its session is not stopped. */
  private allowed(need: 'read' | 'act', session: string): void {
    const on = this.ports.enabled();
    if (need === 'act' && !on.act) throw new ControlError('disabled', 'actOff');
    if (!on.read) throw new ControlError('disabled', 'readOff');
    if (this.stopped.has(session)) throw new ControlError('stopped', 'userStopped');
    this.sessions.add(session);
  }

  /** `allowed`, and for an act the user's input watched, so that the user's own input stops it. A session that may act asks
   *  for the watch at its first read: input before its first act counts against the snapshot it acts on. `watch`: a read
   *  that asks for the watch though its session may not act (agentd waiting for the user's own step). */
  private async require(need: 'read' | 'act', session: string, target: ControlTarget, watch = false): Promise<void> {
    this.allowed(need, session);
    this.target = { target, session };
    if (need !== 'act') {
      if ((watch || this.ports.enabled().act) && !this.watching.has(session)) {
        this.watching.add(session);
        if (!this.inputMonitorAvailable) await this.watchInput(true);
      }
      return;
    }
    this.acted.add(session);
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

  private async observe(session: string, params: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    const asked = asObject(params.target) ?? params, named = requestedInteger(asked, 'window_id', WINDOW_ID_MAX) !== null;
    const { target, app } = await this.resolve(asked, signal);
    if (!named && !this.tasks.get(session)?.has(target.windowId)) {
      const listed = await this.listed([target.windowId], signal);
      if (listed.filter((w) => w.windowId === target.windowId).length !== 1 || lookalikes(listed, target.windowId).length > 0) {
        throw new ControlError('target_ambiguous', 'windowAmbiguous');
      }
    }
    await this.require('read', session, target, params.watch_input === true);
    const text = params.include_text === true, image = params.include_image === true;
    // The user's inputs counted before the read, so that one during it shows at the next.
    const inputs = this.inputMonitorAvailable ? (params.streaming === true ? this.takeoverRevision : this.inputRevision) : null;
    if (params.streaming === true && inputs !== null && this.ports.now() < this.quietUntil) {
      // Opening an approved turn just after the panel click can otherwise reject the approval itself.
      // Wait before obtaining a snapshot, never delay and then reuse an old one.
      await this.waitForQuiet(inputs, signal);
    }
    this.publish('observing', i18n.t('appMain:control.observing'));
    const previous = params.fresh === true ? undefined : this.previousSnapshot(session, target, text);
    // An app just launched may not answer AX yet (the helper's `ax_timeout`): it is read once more.
    const begin = this.inputRevision;
    let retryWait: number | undefined;
    let result = await this.read(session, target, text, image, previous, signal, params.streaming === true).catch(async (e: unknown) => {
      if (!(e instanceof ControlError && e.helperCode === 'ax_timeout')) throw e;
      const retry = performance.now();
      await this.ports.sleep(AX_RETRY_MS, signal);
      retryWait = performance.now() - retry;
      return this.read(session, target, text, image, previous, signal, params.streaming === true);
    });
    if (params.streaming === true && inputs !== null) {
      if (begin !== this.inputRevision && inputs === this.takeoverRevision) {
        await this.waitForQuiet(inputs, signal);
        result = await this.read(session, target, text, image, undefined, signal, true);
      }
      if (inputs !== this.takeoverRevision) throw new ControlError('user_paused', 'userTookInput');
    }
    this.publish('ready', i18n.t('appMain:control.observed', { count: (result.elements as unknown[]).length }));
    if (params.streaming === true && retryWait !== undefined) result.ax_retry_wait_ms = retryWait;
    const read = this.observed.get(result.snapshot_id as string);
    if (read) read.named = named;
    // agentd checks a bundle_id it asked for against these as chooseApp matches it.
    return { ...result, user_inputs: inputs, app_names: [app.exe, app.name].filter((n) => n !== null) };
  }

  /** One `control.observe` of `target`, a diff against `previous` when the helper still has it; it is the session's live
   *  observation of that window after. */
  private async read(session: string, target: ControlTarget, text: boolean, image: boolean, previous: string | undefined,
    signal: AbortSignal, streaming = false): Promise<Record<string, unknown>> {
    const input = this.inputMonitorAvailable ? this.inputRevision : null, takeover = this.takeoverRevision, heard = this.heard;
    let crop = image ? await this.ports.sharedCrop?.(target) : null;
    // A window the user is sharing now needs no other consent for its picture.
    const pictured = () => image && (!!crop || this.ports.enabled().images);
    throwIfAborted(signal);
    const r = await this.call('control.observe', { pid: target.pid, window_id: target.windowId, lifetime_ms: SNAPSHOT.seconds * 1000,
      include_text: text, include_image: pictured() && !crop, ...(previous !== undefined && { previous }),
      ...(text && streaming && { selection_range: true }) }, signal);
    // A share stopped or paused during the walk no longer vouches for the window's picture: cut it again from the share now.
    const cropped = !!crop, first = crop;
    if (crop) crop = await this.ports.sharedCrop?.(target);
    if (crop && crop !== first) {
      // The window changed during the walk: what is in the new cut is walked again.
      const again = await this.call('control.observe', { pid: target.pid, window_id: target.windowId, lifetime_ms: SNAPSHOT.seconds * 1000,
        include_text: false, include_image: false }, signal);
      if (again.image_sensitive !== false) throw new ControlError('secure_input', 'secureInput');
    }
    const current = await this.current(target, signal);
    if ((crop || streaming) && !sameFrame(current, target)) throw new ControlError('target_changed', 'targetChangedGeometry');
    await this.require('read', session, target);
    // Nothing is awaited after this: a share stopped until here gives no picture.
    if (crop && !await this.ports.sharedCrop?.(target)) crop = null;
    throwIfAborted(signal);
    // A shared crop must pass the native control walk too. A partial or unknown tree
    // cannot vouch for the image, even when control.observe did not capture it itself.
    const shown = pictured();
    if (shown && r.image_sensitive !== false) throw new ControlError('secure_input', 'secureInput');
    const snapshotId = typeof r.snapshot_id === 'string' ? r.snapshot_id : '';
    if (snapshotId === '') throw new ControlError('native_error', 'toolFailed');
    this.dropObservations((o) => o.session === session && sameTarget(o.target, target));
    this.snapshots.add(session, target, this.now(), snapshotId);
    const elements = observedElements(r.elements);
    const { tree, mode, lines, truncated, focused, selected_text, pointer } = observedTree(r, text);
    this.observed.set(snapshotId, { session, target, elements: new Set(elements.map((e) => e.element_id as string)), text, input, takeover, streaming, focused,
      heard });
    const result: Record<string, unknown> = { snapshot_id: snapshotId, target: targetJSON(target), tree, mode, lines, truncated, elements,
      focused, selected_text, pointer, expires_in_s: SNAPSHOT.seconds };
    if (streaming) {
      for (const field of ['ax_startup_ms', 'ax_tree_ms'] as const) {
        if (typeof r[field] === 'number' && Number.isFinite(r[field])) result[field] = r[field];
      }
    }
    if (text && streaming && Number.isSafeInteger(r.selection_start) && Number.isSafeInteger(r.selection_length)) {
      result.selection_start = r.selection_start;
      result.selection_length = r.selection_length;
    }
    const picture = crop ? { format: 'png', data: crop } : asObject(r.image);
    // The helper took no picture of its own when the first cut held.
    if (image && (!shown || (cropped && !crop))) result.image_withheld = 'screenshots_off';
    if (shown && picture && typeof picture.data === 'string') {
      result.image = { mime_type: picture.format === 'jpeg' ? 'image/jpeg' : 'image/png', data: picture.data };
    }
    return result;
  }

  /** This session's last snapshot of `target` while it is still valid and was read with text as this read is (a diff would
   *  carry the lines it removed), for the helper to answer with a diff. */
  private previousSnapshot(session: string, target: ControlTarget, text: boolean): string | undefined {
    for (const [id, o] of this.observed) {
      if (o.text !== text) continue;
      try {
        this.snapshots.validate(id, session, target, this.now());
        return id;
      } catch {
        // Expired, another session or window, or ended by an act: a full tree.
      }
    }
    return undefined;
  }

  private async valid(session: string, params: Record<string, unknown>, need: 'read' | 'act', signal: AbortSignal) {
    const id = params.snapshot_id;
    const snap = typeof id === 'string' ? this.observed.get(id) : undefined;
    if (typeof id !== 'string' || snap === undefined) throw new ControlError('stale_snapshot', 'windowStale');
    const freshTarget = await this.current(snap.target, signal);
    await this.require(need, session, snap.target);
    this.snapshots.validate(id, session, snap.target, this.now());
    return { id, ...snap, freshTarget };
  }

  private async act(session: string, params: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    const received = this.ports.now();
    if (this.writer && this.writer !== session) throw new ControlError('desktop_busy', 'desktopBusy');
    if (this.intervened.delete(session)) throw new ControlError('user_paused', 'userTookInput');
    const { id, target, elements, text, input, takeover, freshTarget, streaming, focused, heard, named } = await this.valid(session, params, 'act', signal);
    const action = params.action;
    if (typeof action !== 'string') throw new ControlError('invalid_action', 'actionMissing');
    if (!ACTIONS.includes(action)) throw new ControlError('unsupported', 'onlySupports', { actions: ACTIONS.join(' / ') });
    if ((streaming || POINT_ACTIONS.includes(action)) && !sameFrame(freshTarget, target)) {
      throw new ControlError('target_changed', 'targetMoved');
    }
    // Not in a live collaboration: the user picked its window and watches each step.
    if (!streaming) await this.tellApart(session, target.windowId, named === true, heard, signal);
    this.publish('executing', i18n.t('appMain:control.executing', { action }));
    const elementId = params.element_id;
    const helperParams = actParams(id, params, target.frame, typeof elementId === 'string' && elements.has(elementId));
    if (this.stopped.has(session)) throw new ControlError('stopped', 'userStopped');
    // Input while nobody watched was never counted: such a look cannot show that the user did nothing since.
    if (input === null) throw new ControlError('stale_snapshot', 'observationInvalid');
    let before: string | undefined = id;
    // The read an own-typing wait took is this host's alone: no later diff of the caller's may start from it.
    const dropOwnRead = () => {
      if (before !== id) this.dropObservations((o) => o.session === session && sameTarget(o.target, target));
    };
    if (FOCUS_ACTIONS.includes(action) && (this.ports.panelFocused() || this.ports.now() < this.ownKeyQuietUntil)) {
      // A position read before a wait may no longer hold what it held: a pointer step does not wait.
      if (!WAITING_ACTIONS.includes(action)) throw new ControlError('user_typing', 'userTookInput');
      const deadline = this.ports.now() + USER_TYPING_WAIT_MS;
      await this.whileUserTypes(streaming, deadline, signal);
      before = undefined;
      try {
        helperParams.snapshot_id = await this.afterOwnTyping(session, target, text, streaming, id, helperParams.element_id, focused,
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
        this.dropObservations(o => o.session === session);
        // The nudge was this act's: it is answered here, not again at the retry.
        this.intervened.delete(session);
        throw new ControlError('pointer_moved', 'userTookInput');
      }
      this.intervened.delete(session);
      this.ports.log(`computer control: user input pauses this act session=${session}`);
      throw new ControlError('user_paused', 'userTookInput');
    }
    // The waits and reads above end here: nothing goes out after the switch went off, past agentd's wait, or into the bar.
    try {
      this.allowed('act', session);
      if (!this.inputMonitorAvailable) throw new ControlError('input_monitor_unavailable', 'inputMonitor');
      throwIfAborted(signal);
      if (FOCUS_ACTIONS.includes(action) && (this.ports.panelFocused() || this.ports.now() < this.ownKeyQuietUntil)) {
        throw new ControlError('user_typing', 'userTookInput');
      }
      if (this.ports.now() - received > ACT_SEND_MS) throw new ControlError('user_typing', 'userTookInput');
    } catch (e) {
      dropOwnRead();
      throw e;
    }
    const actionId = this.ports.newId();
    if (streaming) {
      this.writer = session;
      helperParams.streaming = true;
      helperParams.action_id = actionId;
    }
    // Retire the grant before entering native code. A reply lost in transit never makes it reusable.
    if (streaming) this.dropObservations(o => o.session === session);
    const acting = this.acting = { session, abort: new AbortController() };
    const stop = AbortSignal.any([signal, acting.abort.signal]);
    // A desktop mutation invalidates every old reference of the acting session and every session's to this window; the
    // settled read is the next one.
    const mutated = (o: { session: string; target: ControlTarget }) => o.session === session || sameTarget(o.target, target);
    try {
      this.actSent = true;
      const r = await this.call('control.act', helperParams, stop).catch((e: unknown) => {
        // Only the helper's own refusal says nothing was done; after a timeout, an exit or an interruption the action may have run.
        if (e instanceof ControlError && ['native_error', 'stopped', 'user_paused'].includes(e.code)) this.dropObservations(mutated);
        if (e instanceof ControlError && action === 'key' && ['action_refused', 'own_shortcut'].includes(e.helperCode ?? '')) {
          throw new ControlError(e.code, 'keyRefused', {}, e.helperCode, e.detail);
        }
        if (e instanceof ControlError && action === 'select' && e.code === 'unsupported') {
          throw new ControlError(e.code, 'selectUnsupported', {}, e.helperCode, e.detail);
        }
        throw e;
      });
      this.tasks.set(session, new Set([...this.tasks.get(session) ?? [], target.windowId]));
      this.dropObservations(mutated);
      const said = (effect: string) => (effect === 'confirmed' ? i18n.t('appMain:control.actConfirmed') : i18n.t('appMain:control.actSent'));
      // A diff can be a blinking caret or a clock. Only a readback can confirm an effect.
      const sent = r.effect === 'confirmed' ? 'confirmed' : 'unverifiable';
      this.publish('verifying', said(sent));
      const done = { action_id: actionId, target: targetJSON(target) };
      try {
        // Live input consumes a new whole snapshot immediately. The engine waits for another frame
        // only if a requested effect is still pending, outside the native input queue.
        const settled = streaming ? await this.read(session, target, text, false, undefined, stop, true)
          : await this.settle(session, target, text, before, stop);
        const effect = sent;
        this.publish(effect === 'confirmed' ? 'completed' : 'ready', said(effect));
        return { ...done, effect, verified: effect === 'confirmed', ...settled,
          ...(streaming && { user_inputs: this.takeoverRevision, user_acted: input !== this.inputRevision }) };
      } catch (e) {
        // The action ran; the user's own input only cut the wait short, and its interruption drops the reads.
        if (e instanceof ControlError && e.code === 'user_paused') return { ...done, effect: sent, verified: sent === 'confirmed', user_acted: true };
        if (streaming && e instanceof ControlError && !stop.aborted) {
          // The helper accepted the input. Losing the subsequent observation, or the window it reads (an OK that closed its
          // dialog), must not erase that fact or yield another actionable snapshot. The caller can only report what it already knows.
          this.publish('ready', said(sent));
          return { ...done, effect: sent, verified: sent === 'confirmed', readback_pending: true };
        }
        throw e;
      }
    } finally {
      this.acting = null;
    }
  }

  /** Until the collaboration bar gives the focus back, `USER_QUIET_MS.key` passed without an own key and, for a live act, no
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

  /** A typed act after the user's keys in this app's own windows: `USER_QUIET_MS.key` without such a key, then the window
   *  read again against the act's snapshot (`acted`), and the act goes on that read only while the window is unchanged since
   *  (element ids are line numbers), it still has `element`, the control focused when the act was read (`focused`) is still
   *  the focused one, and the keyboard focus is in the controlled app. The fresh snapshot id. */
  private async afterOwnTyping(session: string, target: ControlTarget, text: boolean, streaming: boolean, acted: string,
    element: unknown, focused: unknown, deadline: number, signal: AbortSignal): Promise<string> {
    while (this.ports.now() < this.ownKeyQuietUntil) {
      if (this.ownKeyQuietUntil > deadline) throw new ControlError('user_typing', 'userTookInput');
      await this.ports.sleep(Math.max(0, this.ownKeyQuietUntil - this.ports.now()), signal);
      throwIfAborted(signal);
    }
    const fresh = await this.read(session, target, text, false, acted, signal, streaming);
    if (fresh.mode !== 'diff' || fresh.tree !== '') throw new ControlError('stale_snapshot', 'windowStale');
    if (typeof element === 'string' && !(fresh.elements as Record<string, unknown>[]).some((e) => e.element_id === element)) {
      throw new ControlError('element_required', 'elementGone');
    }
    if (fresh.focused !== focused) throw new ControlError('stale_snapshot', 'windowStale');
    const focus = await this.call('ax.focused', {}, signal);
    // Without app_pid (Windows) the focus's own pid tells the app.
    const pid = 'app_pid' in focus ? focus.app_pid : asObject(focus.focus)?.pid;
    if (pid !== target.pid) throw new ControlError('foreground_required', 'foregroundRequired');
    return fresh.snapshot_id as string;
  }

  /** The window acted on, read against the snapshot acted on (`before`; whole without it) until it settles (`SETTLE_STEP_MS`
   *  and the limits beside it); the last read. A window gone is `target_changed`. */
  private async settle(session: string, target: ControlTarget, text: boolean, before: string | undefined, signal: AbortSignal):
    Promise<Record<string, unknown>> {
    const start = this.ports.now();
    const read = async () => {
      let fresh: ControlTarget;
      try {
        fresh = await this.current(target, signal);
      } catch (e) {
        if (e instanceof ControlError && e.code === 'target_ambiguous') throw new ControlError('target_changed', 'targetMoved');
        throw e;
      }
      return this.read(session, fresh, text, false, before, signal);
    };
    // An app opening a menu or a dialog may not answer AX for a moment (the helper's `ax_timeout`): that read is waited
    // out as a busy window is.
    const attempt = (): Promise<{ read: Record<string, unknown> | null; busy: ControlError | null }> => read().then(
      (r) => ({ read: r, busy: null }),
      (e: unknown) => {
        if (e instanceof ControlError && e.helperCode === 'ax_timeout') return { read: null, busy: e };
        throw e;
      });
    let got = await attempt();
    let last = got.read;
    for (;;) {
      const limit = got.read === null || showsBusy(last!.tree as string) ? SETTLE_BUSY_MAX_MS : SETTLE_MAX_MS;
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
      if (last !== null && sameRead(last, next) && !showsBusy(next.tree as string)) return next;
      last = next;
    }
  }

  private async verify(session: string, params: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    const { id, target, elements, text } = await this.valid(session, params, 'read', signal);
    this.publish('verifying', i18n.t('appMain:control.verifying'));
    const ref = params.element_id;
    if (typeof ref !== 'string' || !elements.has(ref)) throw new ControlError('element_required', 'verifyNeedsElement');
    const expectedValue = typeof params.expected_value === 'string' ? params.expected_value : null;
    const expectedTitle = typeof params.expected_title === 'string' ? params.expected_title : null;
    if (expectedValue === null && expectedTitle === null) return { effect: 'unknown', verified: false, reason: '需要明确预期值或标题' };
    const r = await this.call('control.read', { snapshot_id: id, element_id: ref }, signal);
    // A switch's value may come as a number or a boolean; the model names it as text, as the tree shows it.
    const asText = (v: unknown) => (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : null);
    const value = asText(r.value), title = asText(r.title);
    const ok = (expectedValue === null || value === expectedValue) && (expectedTitle === null || title === expectedTitle);
    await this.current(target, signal);
    await this.require('read', session, target);
    this.publish(ok ? 'completed' : 'ready', ok ? i18n.t('appMain:control.verified') : i18n.t('appMain:control.unsatisfied'));
    // What was read goes back only to a session that observed the window with its text.
    return { effect: ok ? 'confirmed' : 'unsatisfied', verified: ok,
      ...(text && { value: value === null ? null : safeText(value), title: title === null ? null : safeText(title) }) };
  }

  /** Ends the observations `which` picks, all of them by default. */
  private dropObservations(which: (o: { session: string; target: ControlTarget }) => boolean = () => true): void {
    this.snapshots.invalidate(which);
    for (const [id, o] of this.observed) if (which(o)) this.observed.delete(id);
  }

  /** Acquires the cancel controller for a queued `session` call; released once the call finishes. */
  private acquireCancel(session: string): { controller: AbortController; pending: number } {
    let entry = this.cancels.get(session);
    if (entry === undefined) this.cancels.set(session, entry = { controller: new AbortController(), pending: 0 });
    entry.pending += 1;
    return entry;
  }

  /** Removes `session`'s cancel controller once its last in-flight call completes normally. */
  private releaseCancel(session: string, entry: { controller: AbortController; pending: number }): void {
    entry.pending -= 1;
    if (entry.pending <= 0 && this.cancels.get(session) === entry) this.cancels.delete(session);
  }

  /** Every request `session` sent so far stops with `why` at its next step, the act at hand at once. */
  private cancel(session: string, why: ControlError): void {
    if (this.writer === session) this.writer = null;
    this.cancels.get(session)?.controller.abort(why);
    this.cancels.delete(session);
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

  /** Every task ends. */
  private endTasks(): void {
    if (this.tasks.size === 0) return;
    this.tasks.clear();
    this.publishRest();
  }

  /** The state after a session's work: what its last request came to, else ready. */
  private publishRest(): void {
    if (this.shown.phase === 'completed' || this.shown.phase === 'failed') this.publish(this.shown.phase, this.shown.action);
    else this.publish('ready', defaultAction());
  }

  /** The state of now, with the window and session last worked on. */
  private publish(phase: ComputerUsePhase, action: string): void {
    this.shown = { phase, action };
    const t = this.target;
    this.update({
      phase, active: this.tasks.size > 0 || WORKING_PHASES.includes(phase), targetApp: t ? this.names.get(t.target.pid) ?? null : null, action,
      scopeChips: t ? [i18n.t('appMain:control.chipWindow', { id: t.target.windowId }),
        i18n.t('appMain:control.chipSession', { id: t.session.slice(-12) })] : [],
    });
  }

  private update(next: ComputerUseActivity): void {
    if (this.closed) return;
    this.activity = displayState(next);
    this.events.send(computerUseState(this.activity, this.ports.enabled()));
    this.onState(this.activity);
  }

  private now(): number {
    return this.ports.now() / 1000;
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
    throw helperFailure(r.error.code, 'message' in r.error ? r.error.message : undefined);
  }

  private async systemPermissions(): Promise<{ ax: boolean; screen: boolean }> {
    const r = await this.ports.helper.request('permissions.status', {});
    // notApplicable: the platform has no such permission (Windows).
    const given = (state: unknown) => state === 'granted' || state === 'notApplicable';
    return { ax: r.ok && given(r.result.accessibility), screen: r.ok && given(r.result.screenRecording) };
  }

  /** Only the latest ask's answer counts. */
  private async watchInput(on: boolean): Promise<void> {
    this.inputMonitorAvailable = false;
    for (const o of this.observed.values()) o.input = null;
    const ask = ++this.inputAsk;
    const r = await this.ports.helper.request('input.watch', { enabled: on }, undefined, 'control');
    if (!r.ok) this.ports.log(`computer control: ${on ? 'user input detection unavailable: ' : ''}input.watch failed code=${r.error.code}`);
    if (ask === this.inputAsk) this.inputMonitorAvailable = on && r.ok;
  }

  private tokenPath(): string {
    const localAppData = shellPlatform() === 'windows' ? windowsFolders(process.env).localAppData : undefined;
    return controlTokenPath(this.ports.endpoint, localAppData);
  }

  private writeToken(token: string): void {
    const path = this.tokenPath();
    try {
      const dir = dirname(path);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (shellPlatform() === 'mac') chmodSync(dir, 0o700);
      writeAtomic(path, token, 0o600);
      this.wroteToken = true;
    } catch (e) {
      this.ports.log(`computer control: token file not written: ${errorText(e)}`);
    }
  }

  private unlinkToken(): void {
    if (!this.wroteToken) return;
    this.wroteToken = false;
    try {
      rmSync(this.tokenPath(), { force: true });
    } catch (e) {
      this.ports.log(`computer control: token file not removed: ${errorText(e)}`);
    }
  }

  private async listen(): Promise<void> {
    const generation = this.helperGeneration;
    const token = randomBytes(32).toString('hex');
    const r = await this.ports.helper.request('control.listen', { endpoint: this.ports.endpoint, token });
    if (!r.ok) {
      this.ports.log(`computer control: control.listen failed code=${r.error.code}`);
    } else if (!this.closed && generation === this.helperGeneration) {
      this.writeToken(token);
    }
    // No input is watched before a session reads.
    await this.systemPermissions();
  }
}
