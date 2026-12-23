// One external service of config.json's `services` (tts, tts_api, tts_openai, tts_breeze, motion, mocap, llm). Under `local`,
// parent_watch.py runs the record's command and ends it when this process is gone; it counts as running once its port listens. A crash restarts it with
// the backoff; quit or restart stops it. `url` and `off` run nothing here; under `url` the address is checked for a listener.
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { connect } from 'node:net';
import { i18n } from '../../common/i18n.ts';
import { type ChildState, crashState, launchFailure } from '../../common/agentd.ts';
import { type Config, firstMissingFrom, serviceInUse, servicePort } from '../../common/config.ts';
import { PLUGINS } from '../../../../../protocol/plugins/plugins.generated.mts';
import type { OpAnswer } from '../../common/op-types.ts';
import type { ServiceView } from '../../common/runtime.ts';
import { ChildSupervisor, portAvailable } from '../agentd/supervisor.ts';
import { appendLog } from '../log.ts';
import type { ServiceId, ServiceRecord } from '../../../../../protocol/ui-bridge/shell.mts';

/** The plug-in each service belongs to, if any: it runs only while that plug-in is on. */
const OWNER = new Map<string, (typeof PLUGINS)[number]['id']>(PLUGINS.flatMap((p) => p.required_services.map((s) => [s, p.id] as const)));

/** Seconds. */
export const SERVICE_TIMING = {
  /** Between SIGTERM and SIGKILL. */
  stop: 4,
  /** Between checks whether a local command's port listens. */
  listenPoll: 0.5,
  /** From launch until the port must listen, as agentd's own start; past it the process is stopped and the service fails. */
  listenDeadline: 90,
  /** Between checks whether a `url` service's address listens. */
  urlRecheck: 60,
} as const;

/** parent_watch.py's first stderr line when it could not start its command (its CANNOT_RUN). */
const CANNOT_RUN = 'parent_watch: cannot run';

/** Whether something accepts a TCP connection at `url`'s host and port. */
function urlListens(url: string, port: number): Promise<boolean> {
  const host = (URL.parse(url)?.hostname ?? '127.0.0.1').replace(/^\[(.*)\]$/, '$1');
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(1000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** What `services.start`, `services.stop` and `services.restart` answer. */
export type ServiceActionResult = OpAnswer<'services.start'>;

export interface ServiceOptions {
  id: ServiceId;
  config: Config;
  /** app/Resources/parent_watch.py, run with `config.python`. */
  watcherScript: string;
  /** Before the watcher script: platform/index.ts `pythonFlags`. */
  pythonFlags?: string[];
  onStatus?: (view: ServiceView) => void;
  /** Multiplies every delay but the listen deadline; tests shorten them. */
  timeScale?: number;
  /** Multiplies the listen deadline alone, for the test that waits it out: a process starting slowly under load must not
   *  outlast a deadline the backoff tests shortened. */
  listenTimeScale?: number;
}

export class ServiceSupervisor extends ChildSupervisor<ServiceOptions> {
  protected readonly name: ServiceId;
  protected readonly grace = SERVICE_TIMING.stop;
  private lastFailure: string | null = null;
  private reachable: boolean | null = null;
  /** Of the process last launched: its command, and whether parent_watch.py said that it cannot run it. */
  private command: { program: string; cannotRun: Promise<boolean> } | null = null;

  constructor(options: ServiceOptions) {
    super(options);
    this.name = options.id;
    this.scale = options.timeScale ?? 1;
  }

  get id(): ServiceId { return this.name; }

  get record(): ServiceRecord {
    return this.config.services[this.id];
  }

  /** Whether this shell runs a process for the record: under `local`, and for a voice record only the one in use. */
  get supervised(): boolean {
    return this.record.mode === 'local' && this.inUse;
  }

  /** A voice record `voice_provider` does not speak through is neither run nor checked. */
  private get inUse(): boolean {
    return serviceInUse(this.id, this.config.voiceProvider);
  }

  /** The plug-in that owns the service is off, so nothing runs or checks it. */
  private get pluginOff(): boolean {
    const owner = OWNER.get(this.id);
    return owner !== undefined && !this.config.plugins[owner];
  }

  get view(): ServiceView {
    // The page shows the state's reason and the detail side by side: the failure that is the reason is not said twice.
    const detail = this.current.kind === 'failed' && this.current.reason === this.lastFailure ? null : this.lastFailure;
    return { mode: this.record.mode, state: this.supervised ? this.current : null, pid: this.pid ?? null, detail,
      reachable: this.record.mode === 'url' ? this.reachable : null };
  }

  protected startChild(): void {
    void this.startService();
  }

  /** Stops the service, then starts it with `config` (config.json read again) and a fresh backoff. */
  override async restart(config: Config): Promise<void> {
    if (JSON.stringify(config.services[this.id]) !== JSON.stringify(this.record)) this.lastFailure = null;
    await super.restart(config);
    this.changed();
  }

  /** A settings save's restart: `restart` only when `config` changes the record, its plug-in's switch or whether
   *  voice_provider uses it; otherwise the service keeps running untouched. */
  restartIfChanged(config: Config): Promise<void> {
    const owner = OWNER.get(this.id), wanted = this.config;
    const changed = JSON.stringify(config.services[this.id]) !== JSON.stringify(wanted.services[this.id])
      || (owner !== undefined && config.plugins[owner] !== wanted.plugins[owner])
      || serviceInUse(this.id, config.voiceProvider) !== serviceInUse(this.id, wanted.voiceProvider);
    return changed ? this.restart(config) : Promise.resolve();
  }

  /** `services.start`: starts the process unless it runs or its plug-in is off. */
  async begin(): Promise<ServiceActionResult> {
    if (!this.supervised) return { ok: false, error: 'not_supervised' };
    if (this.pluginOff) return { ok: false, error: 'plugin_off' };
    if (this.child === null) {
      this.backoff.reset();
      void this.startService();
    }
    return { ok: true };
  }

  async end(): Promise<ServiceActionResult> {
    if (!this.supervised) return { ok: false, error: 'not_supervised' };
    await this.halt('user_stop');
    return { ok: true };
  }

  /** `services.restart`: `end`, then `begin`, which refuses with the plug-in off: then nothing is stopped either. */
  async again(): Promise<ServiceActionResult> {
    if (this.supervised && !this.pluginOff) await this.end();
    return this.begin();
  }

  protected ask(child: ChildProcess): void {
    child.kill('SIGTERM');
  }

  protected override halt(reason: string): Promise<void> {
    this.reachable = null;
    return super.halt(reason);
  }

  protected changed(): void { this.options.onStatus?.(this.view); }

  protected override setState(state: ChildState): void {
    if (state.kind === 'failed') this.lastFailure = state.reason;
    super.setState(state);
  }

  /** Under `url`: whether the address listens now, then again every SERVICE_TIMING.urlRecheck until a stop or restart. */
  private async checkReach(gen: number): Promise<void> {
    const url = this.record.url;
    const ok = await urlListens(url, servicePort(url) ?? (URL.parse(url)?.protocol === 'https:' ? 443 : 80));
    if (gen !== this.generation) return;
    if (ok !== this.reachable) {
      this.reachable = ok;
      this.changed();
    }
    // The checks alone do not keep the shell running.
    this.after(SERVICE_TIMING.urlRecheck, () => void this.checkReach(gen)).unref();
  }

  private async startService(): Promise<void> {
    if (this.ended) return;
    if (!this.supervised || this.pluginOff) {
      // A start still waiting on a port check is abandoned.
      this.generation += 1;
      if (this.record.mode === 'url' && !this.pluginOff && this.inUse) void this.checkReach(this.generation);
      return;
    }
    const r = this.record, port = servicePort(r.url)!;
    const python = firstMissingFrom(this.config.missingComponents, ['runtime.python']);
    if (python !== undefined) return this.setState({ kind: 'failed', reason: i18n.t('appMain:shared.missingComponent', { id: python }) });
    if (this.child !== null) return;
    // A later start abandons this one's checks and rechecks.
    this.generation += 1;
    const gen = this.generation;
    const free = await portAvailable(port);
    if (gen !== this.generation) return;
    if (!free) return this.setState({ kind: 'failed', reason: i18n.t('appMain:services.portInUse', { port }) });
    if (r.cwd !== '' && !existsSync(r.cwd)) return this.setState({ kind: 'failed', reason: i18n.t('appMain:services.cwdMissing', { cwd: r.cwd }) });
    if (this.runCommand(r.command, r.cwd !== '' ? r.cwd : undefined)) this.runningOnceListening(r.url, port);
  }

  /** Checks every SERVICE_TIMING.listenPoll whether the process just launched listens at `url`, then marks it running;
   *  past SERVICE_TIMING.listenDeadline it stops the process and fails. */
  private runningOnceListening(url: string, port: number): void {
    const launched = this.generation, deadline = performance.now() + SERVICE_TIMING.listenDeadline * 1000 * (this.options.listenTimeScale ?? 1);
    const poll = async () => {
      if (launched !== this.generation) return;
      if (await urlListens(url, port)) {
        if (launched === this.generation) this.setState({ kind: 'running' });
        return;
      }
      if (launched !== this.generation) return;
      if (performance.now() < deadline) return void this.after(SERVICE_TIMING.listenPoll, () => void poll());
      const stopped = this.halt('listen_deadline'), halt = this.requests;
      await stopped;
      if (halt !== this.requests) return;
      this.setState({ kind: 'failed', reason: i18n.t('appMain:services.notListening', { port, seconds: SERVICE_TIMING.listenDeadline }) });
    };
    void poll();
  }

  /** Runs `command`, argv as it is and no shell, under parent_watch.py, each output line appended to `<support>/logs/services.log`; false (and failed)
   *  when it cannot. */
  private runCommand(command: string[], cwd: string | undefined): boolean {
    this.setState({ kind: 'starting' });
    const executable = this.config.python;
    const args = [...this.options.pythonFlags ?? [], this.options.watcherScript, '--parent-pid', String(process.pid), '--', ...command];
    let child: ChildProcess;
    try {
      child = spawn(executable, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], cwd });
    } catch (e) {
      this.setState({ kind: 'failed', reason: launchFailure((e as NodeJS.ErrnoException).code, executable) });
      return false;
    }
    // Known once that much of parent_watch.py's stderr or its end is read.
    let head = '', settle: (cannot: boolean) => void = () => {};
    this.command = { program: command[0]!, cannotRun: new Promise((resolve) => { settle = resolve; }) };
    for (const stream of [child.stdout!, child.stderr!]) {
      let rest = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        if (stream === child.stderr && head.length < CANNOT_RUN.length) {
          head += chunk;
          if (head.length >= CANNOT_RUN.length) settle(head.startsWith(CANNOT_RUN));
        }
        const lines = (rest + chunk).split(/\r?\n/);
        rest = lines.pop()!;
        if (lines.length > 0) appendLog(this.config.supportDir, this.id, lines.join('\n'), 'services');
      });
      stream.on('end', () => {
        if (rest !== '') appendLog(this.config.supportDir, this.id, rest, 'services');
        if (stream === child.stderr) settle(head.startsWith(CANNOT_RUN));
      });
    }
    return this.follow(child, executable, () => null) !== null;
  }

  /** The command's own 126 or 127 is a crash; parent_watch.py's, after its CANNOT_RUN line, a path to fix: no retry helps. */
  protected exited(code: number | null): ChildState | null {
    const crash = () => crashState(this.backoff.recordCrash());
    if (code !== 126 && code !== 127) return crash();
    const ended = this.generation, { program, cannotRun } = this.command!;
    void cannotRun.then((cannot) => {
      if (ended === this.generation) this.crashed(cannot ? { kind: 'failed', reason: launchFailure(code === 127 ? 'ENOENT' : 'EACCES', program) } : crash());
    });
    return null;
  }
}
