// Starts the platform helper (ac-helper on macOS, ac-helper.exe on Windows), says hello and watches it:
// restarts after a crash with the 1, 2, 4 … 30 s backoff (every 60 s past Backoff's crash limit) and asks the new helper
// for the watches in effect, gives up on a helper of another version (exit 3, or ops missing from its hello), and on quit sends shutdown, then ends the process.
import type { ChildProcess } from 'node:child_process';
import { dirname, join } from 'node:path';
import { type ChildState, crashState, failedState } from '../../common/agentd.ts';
import { ChildSupervisor } from '../agentd/supervisor.ts';
import { running, stopChild } from '../child.ts';
import type { Link } from '../../../../../protocol/errors/fault.ts';
import { recordCrash, recordError } from '../log.ts';
import { memoryCause, nativeErrno } from '../../../../../protocol/errors/fault.ts';
import { trackActions } from '../stream/activity.ts';
import type { HelperAnswer } from '../../common/push-to-talk.ts';
import { HelperConnection, type HelperEvent, localError, opsOf, PROTOCOL } from './client.ts';
import { trackWorkspace } from './workspace.ts';
import type { HelperOp } from '../../common/ops.generated.ts';

/** Seconds. */
const HELPER_TIMING = {
  /** After the shutdown request, before the helper is ended. */
  shutdownGrace: 1,
  /** Between SIGTERM and SIGKILL; on Windows the first kill already ends the process (TerminateProcess). */
  killGrace: 2,
  /** Before a helper that refused a watch is asked for it again. */
  watchRetry: 30,
} as const;

const ON_OFF_WATCHES = new Set(['workspace.watch', 'presence.watch', 'input.watch', 'input.actions']);

/** Whether a request starts or stops its op's watch; null for an op without one. */
function watchOn(op: string, params: Record<string, unknown>): boolean | null {
  if (op === 'ax.watch') return params.pid != null;
  return ON_OFF_WATCHES.has(op) ? params.enabled === true : null;
}

/** The system grant (protocol/ui-bridge/shell.mts PERMISSION_KINDS) a `permission_denied` of an op lacks; the op's prefix decides. */
function grantOf(op: string): string {
  const prefix = op.slice(0, op.indexOf('.') + 1);
  return ({ 'ax.': 'accessibility', 'input.': 'accessibility', 'control.': 'accessibility', 'windows.': 'accessibility', 'capture.': 'screenRecording',
    'stream.': 'screenRecording', 'desktop.': 'screenRecording', 'ocr.': 'screenRecording', 'ptt.': 'inputMonitoring', 'mic.': 'microphone' } as Record<string, string>)[prefix] ?? 'unknown';
}

export interface HelperOptions {
  executable: string;
  /** The helper's arguments, none in the product: the tests run a Node script with `process.execPath` as the executable. */
  prefix?: string[];
  supportDir: string;
  /** agentd's `--state-dir`: agentd downloads the speech recognition model beside it (paths.py `recognizer_models_dir`). */
  agentdStateDir: string;
  /** `hello.params.client_version`. */
  clientVersion: string;
  onStatus?: (state: ChildState) => void;
  onEvent?: (event: HelperEvent) => void;
  /** Multiplies the backoff and the wait for a shutdown; tests shorten them. */
  timeScale?: number;
  /** Multiplies the request timeouts but hello's (see ConnectionOptions), for the test that waits one out: a helper
   *  answering slowly under load must not outlast a timeout the backoff tests shortened. */
  requestTimeScale?: number;
  /** This app's processes now: each `input.watch` enable's `own_pids`. */
  ownPids?: () => readonly number[];
}

type HelperConfig = Pick<HelperOptions, 'supportDir'>;

export class HelperSupervisor extends ChildSupervisor<HelperOptions & { config: HelperConfig }, HelperConfig> {
  protected readonly name = 'helper';
  protected readonly grace = HELPER_TIMING.shutdownGrace + HELPER_TIMING.killGrace;
  private connection: HelperConnection | null = null;
  private helloResult: Record<string, unknown> | null = null;
  /** The ops the last hello should have listed and did not. */
  private missing: string[] = [];
  /** Why the shell ended the last one; `op`: the one it did not answer. */
  private broke: { reason: string; op?: HelperOp } | null = null;
  /** The watches in effect, replayed after a restart; `seq` drops an answer that a later request to the same watch overtook. */
  private readonly watches = new Map<HelperOp, Record<string, unknown>>();
  private readonly watchSeq = new Map<HelperOp, number>();
  /** Who wants `input.watch` on: the helper has one input watch for all of them. */
  private readonly inputWatchers = new Set<string>();
  /** The `own_pids` the last `input.watch` enable sent. */
  private sentOwnPids = '';

  constructor(options: HelperOptions) {
    super({ ...options, config: options });
    this.scale = options.timeScale ?? 1;
  }

  protected changed(): void { this.options.onStatus?.(this.current); }

  /** The last `hello` answer of the running helper: its platform, `ops` and `events`. */
  get hello(): Record<string, unknown> | null {
    return this.current.kind === 'running' ? this.helloResult : null;
  }

  /** A request to the running helper; `helper_exited` while none runs. `signal`'s abort cancels it (HelperConnection.request).
   *  `input.watch` is on while any `watcher` wants it: a stop is sent only for the last one; each enable carries `own_pids`, and
   *  `presses_only` while 'mouse' is the only one. */
  request<K extends HelperOp>(op: K, params: Record<string, unknown> = {}, signal?: AbortSignal, watcher = ''): Promise<HelperAnswer<K>> {
    if (op === 'input.watch') {
      if (params.enabled === true) this.inputWatchers.add(watcher);
      else this.inputWatchers.delete(watcher);
      if (params.enabled !== true && this.onlyPresses()) params = { enabled: true };
      else if (params.enabled !== true && this.inputWatchers.size > 0) {
        return Promise.resolve({ ok: true, result: { watching: true } } as HelperAnswer<'input.watch'> as HelperAnswer<K>);
      }
      if (params.enabled === true) params = this.inputParams(params);
    }
    const on = watchOn(op, params), seq = (this.watchSeq.get(op) ?? 0) + 1;
    if (on !== null) this.watchSeq.set(op, seq);
    // A stop holds even when no helper runs or its answer never comes; a start counts once the helper confirms it, or
    // when no helper is there to answer it: the next one is asked for it.
    if (on === false) this.watches.delete(op);
    const reply = this.current.kind === 'running' && this.connection ? this.connection.request(op, params, signal)
      : Promise.resolve(localError('helper_exited', 'the helper is not running'));
    void reply.then((r) => {
      if (!r.ok && r.error.code === 'permission_denied') {
        recordError(this.options.supportDir, { component: 'helper', code: 'permission_denied', message: `${grantOf(op)} ${op}`, req: op });
      }
      if (on && (r.ok || r.error.code === 'helper_exited') && this.watchSeq.get(op) === seq) this.watches.set(op, params);
    });
    return reply;
  }

  /** shutdown, then SIGTERM once the helper has not exited after shutdownGrace. */
  protected ask(child: ChildProcess): void {
    // Before hello there is no session to ask; closing stdin is the same shutdown without an answer.
    if (this.current.kind === 'running') void this.connection!.request('shutdown');
    else child.stdin!.end();
    this.after(HELPER_TIMING.shutdownGrace, () => {
      if (!running(child)) return;
      this.log('KILL helper reason=no exit after shutdown');
      child.kill('SIGTERM');
    }).unref();
  }

  protected startChild(): void {
    // Without it macOS's allocator keeps some 300 MB of a released speech recogniser.
    const env = { ...process.env, MallocSpaceEfficient: '1', AC_HELPER_MODELS_DIR: join(dirname(this.options.agentdStateDir), 'voice-models') };
    const child = this.launch(this.options.executable, this.options.prefix ?? [], { env }, 'pipe', 'pipe');
    if (child === null) return;
    this.missing = [];
    this.broke = null;
    const gen = this.generation;
    // Writing to a helper that has just exited fails with EPIPE, which unhandled would end the shell.
    child.stdin!.on('error', () => {});
    const connection = this.connection = new HelperConnection({
      write: (line) => { if (running(child)) child.stdin!.write(line); },
      onBroken: (reason, op) => {
        if (gen !== this.generation) return;
        this.broke = { reason, op };
        this.log(`KILL helper reason=${reason}`);
        this.terminate(child);
      },
      onFault: (op, error) => recordError(this.options.supportDir, { component: 'helper', code: 'part_failed', message: op, detail: error, req: op, fault: { cause: memoryCause(error) ?? (/ in time$/.test(error) ? 'timed_out' : 'internal'), ...nativeErrno(error) } }),
      onEvent: this.options.onEvent,
      log: (line) => this.log(line),
      timeScale: this.options.requestTimeScale ?? 1,
    });
    child.stdout!.on('data', (chunk: Buffer) => connection.feed(chunk));
    child.once('exit', () => connection.close(localError('helper_exited', 'the helper exited')));
    void this.sayHello(gen, connection);
  }

  private async sayHello(gen: number, connection: HelperConnection): Promise<void> {
    const reply = await connection.request('hello', { protocol: PROTOCOL, client: 'electron', client_version: this.options.clientVersion });
    if (gen !== this.generation) return;
    if (!reply.ok) {
      // protocol_mismatch: the helper exits 3 next. Otherwise it is broken; the exit handler takes over.
      this.log(`helper hello failed code=${reply.error.code}`);
      if (reply.error.code !== 'protocol_mismatch' && this.child) {
        this.broke ??= { reason: reply.error.message, ...(reply.error.code === 'helper_timeout' && { op: 'hello' }) };
        this.terminate(this.child);
      }
      return;
    }
    this.missing = opsOf(reply.result.platform).filter((op) => !reply.result.ops.includes(op));
    if (this.missing.length > 0) {
      this.broke = { reason: `no ${this.missing.join(', ')}` };
      this.terminate(this.child!);
      return;
    }
    this.helloResult = reply.result;
    this.log(`helper hello platform=${reply.result.platform} version=${this.options.clientVersion} pid=${reply.result.pid}`);
    this.replayWatches(connection);
    this.setState({ kind: 'running' });
  }

  /** With this helper's own, which the app knows only once it runs. */
  private ownPids(): number[] {
    return [...new Set([...(this.options.ownPids?.() ?? []), ...(this.child?.pid === undefined ? [] : [this.child.pid])])].sort();
  }

  /** Mouse presses are all that 'mouse' reads: no event goes out for the user's typing and moves while it is alone. */
  private onlyPresses(): boolean { return this.inputWatchers.size === 1 && this.inputWatchers.has('mouse'); }

  /** `input.watch` enable params as this app's processes and the watchers are now. */
  private inputParams(params: Record<string, unknown>): Record<string, unknown> {
    const pids = this.ownPids();
    this.sentOwnPids = pids.join(',');
    return { ...params, own_pids: pids, presses_only: this.onlyPresses() };
  }

  /** This app's processes may have changed: the input watch in effect is asked for again when they did. */
  ownPidsChanged(): void {
    const last = this.watches.get('input.watch'), connection = this.connection;
    if (last === undefined || connection === null || this.current.kind !== 'running') return;
    if (this.ownPids().join(',') === this.sentOwnPids) return;
    const params = this.inputParams(last);
    this.watches.set('input.watch', params);
    void connection.request('input.watch', params).then((r) => {
      if (r.ok) return;
      this.sentOwnPids = '';
      this.log(`helper input.watch own_pids failed code=${r.error.code}`);
    });
  }

  /** A new helper has no watches; each one in effect is asked for again before anyone else asks. */
  private replayWatches(connection: HelperConnection): void {
    for (const op of this.watches.keys()) this.replay(connection, op, true);
  }

  /** A refused watch stays in effect: this helper is asked for it again later, and the next one at its start. `first` logs a refusal. */
  private replay(connection: HelperConnection, op: HelperOp, first: boolean): void {
    const last = this.watches.get(op)!, seq = this.watchSeq.get(op);
    const reply = op === 'input.actions' ? trackActions(this, true, connection.request(op, last))
      : op === 'workspace.watch' ? trackWorkspace(this, connection.request(op, last))
      : connection.request(op, op === 'input.watch' ? this.inputParams(last) : last);
    void reply.then((r) => {
      if (r.ok || connection !== this.connection) return;
      if (first) this.log(`helper replay ${op} failed code=${r.error.code}`);
      // Whoever watches an app's elements asks again when the front app changes; the app may be gone for good.
      if (!ON_OFF_WATCHES.has(op)) return;
      this.after(HELPER_TIMING.watchRetry, () => {
        if (connection === this.connection && this.current.kind === 'running' && this.watchSeq.get(op) === seq) this.replay(connection, op, false);
      }).unref();
    });
  }

  protected exited(code: number | null, signal: NodeJS.Signals | null, message: string, cause: string | null,
    where: () => Promise<Link | null>): ChildState {
    const detail = cause !== null && { detail: cause }, wrong = code === 3;
    const { broke } = this, record = { component: 'helper', code: 'helper_exit', message, ...this.gone } as const;
    if (broke !== null) recordError(this.options.supportDir, { ...record, detail: broke.reason, req: broke.op, fault: { cause: this.missing.length > 0 ? 'version_mismatch' : broke.op === undefined ? 'internal' : 'timed_out' } });
    // It ends with 0 when it is asked to or its stdin closes.
    else if (code !== 0) {
      recordCrash(this.options.supportDir, { ...record, ...detail, exit: signal ?? code ?? undefined, fault: { cause: wrong ? 'version_mismatch' : 'crashed' } },
        wrong ? Promise.resolve(null) : where());
    }
    if (this.missing.length > 0) return failedState({ code: 'helper_protocol_mismatch', detail: `wrong version: no ${this.missing.join(', ')}` });
    return code === 3 ? failedState({ code: 'helper_protocol_mismatch', detail: `client protocol ${PROTOCOL}` })
      : crashState(this.backoff.recordCrash(), { code: 'helper_exit', ...detail });
  }

  /** SIGTERM, then SIGKILL after killGrace. */
  private terminate(child: ChildProcess): void {
    if (running(child)) void stopChild(child, () => child.kill('SIGTERM'), HELPER_TIMING.killGrace * 1000 * this.scale);
  }
}
