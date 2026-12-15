// Computer control over the platform helper: agentd's desktop tools come in
// as `control.request` events from the endpoint `control.listen` made, the plug-ins and refusals are checked here
// (src/common/computer-control.ts), and only then does the helper observe, act or read. One request runs at a time; a Stop, a cancel or the user's own input interrupts at once and is cleaned up after it.
import { i18n } from '../../common/i18n.ts';
import type { BlacklistRules } from '../../common/attention.ts';
import {
  ACTIONS, actEffect, actParams, appRefusal, chooseApp, type ComputerUseActivity, type ComputerUsePhase,
  computerUseState, type ControlEnabled, ControlError, type ControlRequest, type ControlResponse, ControlSnapshots, type ControlTarget,
  decodeApps, decodeRequest, defaultAction, displayState, DRIVER, errorResponse, helperFailure, initialActivity, MESSAGES,
  observedElements, observedTree, okResponse, PID_MAX, POINT_ACTIONS, requestedInteger, safeText, sameFrame, sameRead, sameTarget, SETTLE_BUSY_MAX_MS,
  SETTLE_MAX_MS, AX_RETRY_MS, SETTLE_STEP_MS, showsBusy, SNAPSHOT, targetJSON, titleRefusal, USER_QUIET_MS, validSession, WINDOW_ID_MAX,
} from '../../common/computer-control.ts';
import { asObject } from '../../common/json.ts';
import type { HelperAnswer } from '../../common/push-to-talk.ts';
import { PushSource } from '../../common/push.ts';
import { decodeWindows } from '../../common/screen-context.ts';

export interface ControlPorts {
  /** `signal`'s abort sends C12 `cancel` for the request in flight; `watcher`: HelperSupervisor.request's. */
  helper: { request(op: string, params?: Record<string, unknown>, signal?: AbortSignal, watcher?: string): Promise<HelperAnswer> };
  /** `control.listen`'s endpoint (common/agentd.ts `controlEndpoint`). */
  endpoint: string;
  /** config.json's `screen_reading` and `computer_use` plug-ins now; both off while config.json fails to load. */
  enabled(): ControlEnabled;
  /** `<agentd_state_dir>/blacklist.json`'s rules now. */
  blacklist(): BlacklistRules;
  /** This shell's processes (main and helper), never a target. */
  ownPids(): readonly number[];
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

export class ControlHost {
  /** `computerUse.onState`: protocol.ts `ComputerUseState` on every published state, none replayed. */
  readonly events = new PushSource('state', { replay: false });
  /** Each published state, for the stack card. */
  onState: (state: ComputerUseActivity) => void = () => {};
  private readonly ports: ControlPorts;
  private readonly snapshots = new ControlSnapshots();
  /** The live observation: the helper's snapshot id, its target, its element ids, whether it was read with text and the
   *  `inputRevision` its read began at. */
  private observed = new Map<string, { target: ControlTarget; elements: Set<string>; text: boolean; input: number }>();
  /** Sessions that observed, acted or verified since agentd last released them. */
  private readonly sessions = new Set<string>();
  /** Sessions that acted since agentd last released them: while there are any, the user's input is watched. */
  private readonly acted = new Set<string>();
  /** Sessions a Stop ended: refused until agentd releases them. */
  private readonly stopped = new Set<string>();
  /** Acting sessions the user's input came in on while no act of theirs was at hand: their next act is `user_paused`. */
  private readonly intervened = new Set<string>();
  /** Bumped by the user's own input, whether or not a session acted: an act on a snapshot read before it is not sent. */
  private inputRevision = 0;
  /** Unix milliseconds of the user's last input. */
  private lastInputAt = -Infinity;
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
  /** The act at hand, at the helper or while its window settles, and its session; every interruption aborts it with its own
   *  refusal. */
  private acting: { session: string; abort: AbortController } | null = null;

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
    this.watching.clear();
    this.helperGeneration += 1;
    void this.enqueue(() => this.dropObservations());
  }

  /** A helper event: `control.request` is answered, `input.activity` is the user taking over. */
  event(name: string, data: Record<string, unknown>): void {
    if (this.closed) return;
    if (name === 'input.activity') {
      if (data.kind === 'mouse_up') return;
      void this.userIntervened();
    } else if (name === 'control.request' && Number.isInteger(data.conn)) void this.serve(data.conn as number, data.request);
  }

  /** `computerUse.stop`: the act at hand is cancelled, and every session at work is refused until agentd releases it. */
  stopControl(): Promise<void> {
    for (const session of this.sessions) this.stopped.add(session);
    return this.interruptAll(new ControlError('stopped', 'userStopped'), MESSAGES.stopped);
  }

  /** The shell quits: nothing is published after. */
  stop(): Promise<void> {
    this.closed = true;
    if (this.acted.size > 0 || this.watching.size > 0) void this.watchInput(false);
    return this.interruptAll(new ControlError('stopped', 'userStopped'), MESSAGES.closed);
  }

  /** The user's own key, click or scroll: any act after needs a fresh observation and `USER_QUIET_MS` without input. While a
   *  session acts, the act at hand also stops and the observations end, and every other acting session's next act is
   *  `user_paused`. */
  userIntervened(): Promise<void> {
    this.inputRevision += 1;
    this.lastInputAt = this.ports.now();
    if (this.acted.size === 0) return Promise.resolve();
    for (const session of this.acted) {
      if (this.acting?.session === session || this.intervened.has(session)) continue;
      this.intervened.add(session);
      this.ports.log(`computer control: user input marks the next act session=${session}`);
    }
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
    if (request.method === 'desktop_cancel') {
      if (!validSession(session)) return Promise.resolve(errorResponse(id, 'invalid_request', '请求缺少会话或方法', false));
      const known = this.sessions.has(session);
      if (this.acting?.session === session) this.acting.abort.abort(new ControlError('stopped', 'actionStopped'));
      // The interruption is at once; the cleanup waits for the request in flight.
      if (known) {
        void this.enqueue(() => {
          this.dropObservations();
          this.publish('paused', i18n.t('appMain:control.cancelled'));
        });
      }
      return Promise.resolve(okResponse(id, { cancelled: known, cleanup_pending: known }));
    }
    if (request.method === 'desktop_release') {
      if (!validSession(session)) return Promise.resolve(errorResponse(id, 'invalid_request', '请求缺少会话或方法', false));
      if (this.acting?.session === session) this.acting.abort.abort(new ControlError('stopped', 'actionStopped'));
      return this.enqueue(async () => {
        const known = this.sessions.delete(session);
        this.stopped.delete(session);
        this.intervened.delete(session);
        const watched = [this.acted.delete(session), this.watching.delete(session)].includes(true);
        if (watched && this.acted.size === 0 && this.watching.size === 0) await this.watchInput(false);
        if (!known) return okResponse(id, { released: false });
        this.dropObservations();
        if (this.shown.phase === 'completed' || this.shown.phase === 'failed') this.publish(this.shown.phase, this.shown.action);
        else this.publish('ready', defaultAction());
        return okResponse(id, { released: true });
      });
    }
    return this.enqueue(async () => {
      try {
        const method = request.method;
        if (!validSession(session) || method === null) throw new ControlError('invalid_request', 'invalidRequest');
        const params = request.params;
        if (method === 'desktop_status') return okResponse(id, await this.status(session, params));
        if (!['desktop_observe', 'desktop_act', 'desktop_verify'].includes(method)) throw new ControlError('unknown_method', 'unknownMethod');
        this.allowed(method === 'desktop_act' ? 'act' : 'read', session);
        if (method === 'desktop_observe') return okResponse(id, await this.observe(session, params));
        if (method === 'desktop_act') return okResponse(id, await this.act(session, params));
        return okResponse(id, await this.verify(session, params));
      } catch (e) {
        if (e instanceof ControlError) {
          if (e.code !== 'user_paused') this.publish('failed', e.shown());
          return errorResponse(id, e.code, e.message, false);
        }
        this.ports.log(`computer control: ${String(e)}`);
        this.publish('failed', i18n.t('appMain:control.failed'));
        return errorResponse(id, 'native_error', '桌面工具未能完成', false);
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
    if (on.read && target) status.windows = await this.statusTargets(target);
    return status;
  }

  /** One app's windows the rules let through, ids and geometry only, at most 32. */
  private async statusTargets(raw: Record<string, unknown>): Promise<Record<string, unknown>[]> {
    const pid = requestedInteger(raw, 'pid', PID_MAX), bundle = typeof raw.bundle_id === 'string' ? raw.bundle_id : null;
    if (pid === null && bundle === null) throw new ControlError('target_required', 'targetRequired');
    const ownPids = this.ports.ownPids();
    let app;
    try {
      app = chooseApp(decodeApps(await this.call('apps.running', {})), pid, bundle, ownPids);
    } catch (e) {
      if (e instanceof ControlError && e.code === 'target_ambiguous') throw new ControlError('target_ambiguous', 'targetAmbiguous');
      throw e;
    }
    const refusal = appRefusal(app, this.ports.blacklist(), ownPids);
    if (refusal) throw refusal;
    const windows = decodeWindows(await this.call('windows.list', { pid: app.pid, layer0_only: true, include_titles: true }));
    return windows.filter((w) => w.pid === app.pid && titleRefusal(app, w.title, this.ports.blacklist(), ownPids) === null).slice(0, 32)
      .map((w) => ({ window_id: w.windowId, pid: app.pid, bundle_id: app.appId, bounds: w.bounds }));
  }

  /** The one running app and its one visible window the request names, or why not. Every
   *  observe, act and verify passes the title rules here. */
  private async resolve(raw: Record<string, unknown>): Promise<{ target: ControlTarget }> {
    const pid = requestedInteger(raw, 'pid', PID_MAX), bundle = typeof raw.bundle_id === 'string' ? raw.bundle_id : null;
    const ownPids = this.ports.ownPids();
    const app = chooseApp(decodeApps(await this.call('apps.running', {})), pid, bundle, ownPids);
    const refusal = appRefusal(app, this.ports.blacklist(), ownPids);
    if (refusal) throw refusal;
    // Layer 0 only: system permission, login and password dialogs sit above it and are never a target.
    const windows = decodeWindows(await this.call('windows.list', { pid: app.pid, layer0_only: true, include_titles: true }))
      .filter((w) => w.pid === app.pid);
    const requested = requestedInteger(raw, 'window_id', WINDOW_ID_MAX);
    const candidates = windows.filter((w) => requested === null || w.windowId === requested);
    if (candidates.length !== 1) throw new ControlError('target_ambiguous', 'windowAmbiguous');
    const w = candidates[0];
    const titled = titleRefusal(app, w.title, this.ports.blacklist(), ownPids);
    if (titled) throw titled;
    this.names.set(app.pid, app.name);
    return { target: { bundleId: app.appId, pid: app.pid, windowId: w.windowId, launchedAt: app.launchedAt, frame: w.bounds } };
  }

  private async current(target: ControlTarget): Promise<ControlTarget> {
    const fresh = await this.resolve({ pid: target.pid, window_id: target.windowId });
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

  private async observe(session: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { target } = await this.resolve(asObject(params.target) ?? params);
    await this.require('read', session, target, params.watch_input === true);
    const text = params.include_text === true, image = params.include_image === true;
    // The user's inputs counted before the read, so that one during it shows at the next.
    const inputs = this.inputMonitorAvailable ? this.inputRevision : null;
    this.publish('observing', i18n.t('appMain:control.observing'));
    const previous = params.fresh === true ? undefined : this.previousSnapshot(session, target);
    // An app just launched may not answer AX yet (the helper's `ax_timeout`): it is read once more.
    const result = await this.read(session, target, text, image, previous).catch(async (e: unknown) => {
      if (!(e instanceof ControlError && e.helperCode === 'ax_timeout')) throw e;
      await this.ports.sleep(AX_RETRY_MS, new AbortController().signal);
      return this.read(session, target, text, image, previous);
    });
    this.publish('ready', i18n.t('appMain:control.observed', { count: (result.elements as unknown[]).length }));
    return { ...result, user_inputs: inputs };
  }

  /** One `control.observe` of `target`, a diff against `previous` when the helper still has it; it is the live observation
   *  after. */
  private async read(session: string, target: ControlTarget, text: boolean, image: boolean, previous: string | undefined,
    signal?: AbortSignal): Promise<Record<string, unknown>> {
    const input = this.inputRevision;
    const r = await this.call('control.observe', { pid: target.pid, window_id: target.windowId, include_text: text, include_image: image,
      ...(previous !== undefined && { previous }) }, signal);
    await this.current(target);
    await this.require('read', session, target);
    const snapshotId = typeof r.snapshot_id === 'string' ? r.snapshot_id : '';
    if (snapshotId === '') throw new ControlError('native_error', 'toolFailed');
    this.snapshots.add(session, target, this.now(), snapshotId);
    const elements = observedElements(r.elements);
    this.observed = new Map([[snapshotId, { target, elements: new Set(elements.map((e) => e.element_id as string)), text, input }]]);
    const { tree, mode, lines, truncated, focused, selected_text, pointer } = observedTree(r, text);
    const result: Record<string, unknown> = { snapshot_id: snapshotId, target: targetJSON(target), tree, mode, lines, truncated, elements,
      focused, selected_text, pointer, expires_in_s: SNAPSHOT.seconds };
    const picture = asObject(r.image);
    if (image && picture && typeof picture.data === 'string') {
      result.image = { mime_type: picture.format === 'jpeg' ? 'image/jpeg' : 'image/png', data: picture.data };
    }
    return result;
  }

  /** This session's last snapshot of `target` while it is still valid, for the helper to answer with a diff. */
  private previousSnapshot(session: string, target: ControlTarget): string | undefined {
    for (const id of this.observed.keys()) {
      try {
        this.snapshots.validate(id, session, target, this.now());
        return id;
      } catch {
        // Expired, another session or window, or ended by an act: a full tree.
      }
    }
    return undefined;
  }

  private async valid(session: string, params: Record<string, unknown>, need: 'read' | 'act') {
    const id = params.snapshot_id;
    const snap = typeof id === 'string' ? this.observed.get(id) : undefined;
    if (typeof id !== 'string' || snap === undefined) throw new ControlError('stale_snapshot', 'windowStale');
    const freshTarget = await this.current(snap.target);
    await this.require(need, session, snap.target);
    this.snapshots.validate(id, session, snap.target, this.now());
    return { id, ...snap, freshTarget };
  }

  private async act(session: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.intervened.delete(session)) throw new ControlError('user_paused', 'userTookInput');
    const { id, target, elements, text, input, freshTarget } = await this.valid(session, params, 'act');
    const action = params.action;
    if (typeof action !== 'string') throw new ControlError('invalid_action', 'actionMissing');
    if (!ACTIONS.includes(action)) throw new ControlError('unsupported', 'onlySupports', { actions: ACTIONS.join(' / ') });
    if (POINT_ACTIONS.includes(action) && !sameFrame(freshTarget, target)) {
      throw new ControlError('target_changed', 'targetMoved');
    }
    this.publish('executing', i18n.t('appMain:control.executing', { action }));
    const elementId = params.element_id;
    const helperParams = actParams(id, params, target.frame, typeof elementId === 'string' && elements.has(elementId));
    if (this.stopped.has(session)) throw new ControlError('stopped', 'userStopped');
    if (this.inputRevision !== input || this.ports.now() - this.lastInputAt < USER_QUIET_MS) {
      this.intervened.delete(session);
      this.ports.log(`computer control: user input pauses this act session=${session}`);
      throw new ControlError('user_paused', 'userTookInput');
    }
    const acting = this.acting = { session, abort: new AbortController() };
    try {
      const r = await this.call('control.act', helperParams, acting.abort.signal).catch((e: unknown) => {
        // Only the helper's own refusal says nothing was done; after a timeout, an exit or an interruption the action may have run.
        if (e instanceof ControlError && ['native_error', 'stopped', 'user_paused'].includes(e.code)) this.dropObservations();
        if (e instanceof ControlError && action === 'key' && e.code === 'action_refused') {
          throw new ControlError(e.code, 'keyRefused', {}, e.helperCode, e.detail);
        }
        if (e instanceof ControlError && action === 'select' && e.code === 'unsupported') {
          throw new ControlError(e.code, 'selectUnsupported', {}, e.helperCode, e.detail);
        }
        throw e;
      });
      // A desktop mutation invalidates every old target reference; the settled read is the next one.
      this.dropObservations();
      const sent = actEffect(r.effect, null);
      this.publish('verifying', sent === 'confirmed' ? i18n.t('appMain:control.actConfirmed') : i18n.t('appMain:control.actSent'));
      const done = { action_id: this.ports.newId(), target: targetJSON(target) };
      try {
        const settled = await this.settle(session, target, text, id, acting.abort.signal);
        const effect = actEffect(r.effect, settled);
        return { ...done, effect, verified: effect === 'confirmed', ...settled };
      } catch (e) {
        // The action ran; the user's own input only cut the wait short, and its interruption drops the reads.
        if (e instanceof ControlError && e.code === 'user_paused') return { ...done, effect: sent, verified: sent === 'confirmed', user_acted: true };
        throw e;
      }
    } finally {
      this.acting = null;
    }
  }

  /** The window acted on, read against the snapshot acted on (`before`) until it settles (`SETTLE_STEP_MS` and the limits
   *  beside it); the last read. A window gone is `target_changed`. */
  private async settle(session: string, target: ControlTarget, text: boolean, before: string, signal: AbortSignal):
    Promise<Record<string, unknown>> {
    const start = this.ports.now();
    const read = async () => {
      let fresh: ControlTarget;
      try {
        fresh = await this.current(target);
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
      if (signal.aborted) throw signal.reason instanceof ControlError ? signal.reason : new ControlError('stopped', 'actionStopped');
      got = await attempt();
      const next = got.read;
      if (next === null) continue;
      if (last !== null && sameRead(last, next) && !showsBusy(next.tree as string)) return next;
      last = next;
    }
  }

  private async verify(session: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { id, target, elements, text } = await this.valid(session, params, 'read');
    this.publish('verifying', i18n.t('appMain:control.verifying'));
    const ref = params.element_id;
    if (typeof ref !== 'string' || !elements.has(ref)) throw new ControlError('element_required', 'verifyNeedsElement');
    const expectedValue = typeof params.expected_value === 'string' ? params.expected_value : null;
    const expectedTitle = typeof params.expected_title === 'string' ? params.expected_title : null;
    if (expectedValue === null && expectedTitle === null) return { effect: 'unknown', verified: false, reason: '需要明确预期值或标题' };
    const r = await this.call('control.read', { snapshot_id: id, element_id: ref });
    // A switch's value may come as a number or a boolean; the model names it as text, as the tree shows it.
    const asText = (v: unknown) => (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : null);
    const value = asText(r.value), title = asText(r.title);
    const ok = (expectedValue === null || value === expectedValue) && (expectedTitle === null || title === expectedTitle);
    await this.current(target);
    await this.require('read', session, target);
    this.publish(ok ? 'completed' : 'ready', ok ? i18n.t('appMain:control.verified') : i18n.t('appMain:control.unsatisfied'));
    // What was read goes back only to a session that observed the window with its text.
    return { effect: ok ? 'confirmed' : 'unsatisfied', verified: ok,
      ...(text && { value: value === null ? null : safeText(value), title: title === null ? null : safeText(title) }) };
  }

  private dropObservations(): void {
    this.snapshots.invalidate();
    this.observed.clear();
  }

  /** Aborts the act at the helper with `why` at once; then, after the request in flight, drops the observations. */
  private interruptAll(why: ControlError, message: string): Promise<void> {
    this.acting?.abort.abort(why);
    return this.enqueue(() => {
      this.dropObservations();
      this.publish('paused', message);
    });
  }

  /** The state of now, with the window and session last worked on. */
  private publish(phase: ComputerUsePhase, action: string): void {
    this.shown = { phase, action };
    const t = this.target;
    this.update({
      phase, targetApp: t ? this.names.get(t.target.pid) ?? null : null, action,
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

  private async call(op: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const r = await this.ports.helper.request(op, params, signal);
    // The helper may have acted before the cancel reached it; an interrupted request's success is not one.
    if (signal?.aborted) throw signal.reason instanceof ControlError ? signal.reason : new ControlError('stopped', 'actionStopped');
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
    const ask = ++this.inputAsk;
    const r = await this.ports.helper.request('input.watch', { enabled: on }, undefined, 'control');
    if (!r.ok) this.ports.log(`computer control: ${on ? 'user input detection unavailable: ' : ''}input.watch failed code=${r.error.code}`);
    if (ask === this.inputAsk) this.inputMonitorAvailable = on && r.ok;
  }

  private async listen(): Promise<void> {
    const r = await this.ports.helper.request('control.listen', { endpoint: this.ports.endpoint });
    if (!r.ok) this.ports.log(`computer control: control.listen failed code=${r.error.code}`);
    // No input is watched before a session reads.
    await this.systemPermissions();
  }
}
