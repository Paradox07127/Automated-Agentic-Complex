// One external service of config.json's `services` (tts, tts_api, tts_openai, tts_breeze, motion, mocap, llm). Under `ssh`, parent_watch.py runs `ssh -N -L` and
// ends it when this process is gone; the tunnel counts as running once its port listens; a port already served by this user's ssh is used as it is. Under `local`,
// parent_watch.py runs the record's command, which counts as running once its port listens. A crash restarts either with
// the backoff; quit or restart stops it. `url` and `off` run nothing here; under `url` the address is checked for a listener.
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { connect } from 'node:net';
import { i18n } from '../../common/i18n.ts';
import { type ChildState, crashState, launchFailure } from '../../common/agentd.ts';
import { type Config, firstMissingFrom, serviceInUse, servicePort } from '../../common/config.ts';
import { PLUGINS } from '../../../../../protocol/plugins/plugins.generated.mts';
import type { ServiceView, SlotState } from '../../common/runtime.ts';
import { ChildSupervisor, portAvailable } from '../agentd/supervisor.ts';
import { appendLog } from '../log.ts';
import { type Listener, ownSshListeners, portListeners, shellPlatform, sshPath } from '../platform/index.ts';
import type { ServiceId, ServiceRecord, ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';

/** The plug-in each service belongs to, if any: it runs only while that plug-in is on. */
const OWNER = new Map<string, (typeof PLUGINS)[number]['id']>(PLUGINS.flatMap((p) => p.required_services.map((s) => [s, p.id] as const)));

/** Seconds. */
export const SERVICE_TIMING = {
  /** Between checks of a tunnel port served by an existing ssh listener. */
  externalRecheck: 60,
  /** Between SIGTERM and SIGKILL. */
  stop: 4,
  /** Between checks whether a local command's or a tunnel's port listens. */
  listenPoll: 0.5,
  /** From launch until the port must listen, as agentd's own start; past it the process is stopped and the service fails. */
  listenDeadline: 90,
  /** A remote `ensure`, which may cold-start the service; agentd's own ensure waits as long. */
  ensure: 200,
  /** A remote `stop` or `status`. */
  remote: 30,
  /** Between checks whether a `url` service's address listens. */
  urlRecheck: 60,
} as const;

/** ssh's argv forwarding `port` from `host` to the same port on this machine. */
function tunnelArguments(host: string, port: number, platform: ShellPlatform): string[] {
  return [sshPath(platform, process.env), '-N', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=15', '-o', 'GatewayPorts=no', '-L', `127.0.0.1:${port}:127.0.0.1:${port}`, '--', host];
}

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

type RemoteAction = 'ensure' | 'stop' | 'status';
/** The first stdout line of a remote action; `ok` when ssh exited 0 and the line starts with the action's success word. */
interface RemoteReply { ok: boolean; line: string }
const SUCCESS: Record<RemoteAction, string[]> = { ensure: ['ready'], stop: ['stopped'], status: ['running', 'stopped'] };

/** Runs `script action` on `host` over ssh, killed when `signal` aborts; a timeout, an abort or a missing ssh reads as a
 *  failed line. */
function runRemote(host: string, script: string, action: RemoteAction, platform: ShellPlatform,
  signal: AbortSignal): Promise<RemoteReply> {
  const timeout = (action === 'ensure' ? SERVICE_TIMING.ensure : SERVICE_TIMING.remote) * 1000;
  return new Promise((resolve) => {
    execFile(sshPath(platform, process.env), ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '--', host, script, action], { windowsHide: true, timeout, signal }, (error, stdout) => {
      const first = String(stdout).split(/\r?\n/)[0]!.trim();
      const status = error === null ? 0 : typeof error.code === 'number' ? error.code : null;
      const line = first !== '' ? first : signal.aborted ? 'fail aborted' : error?.killed ? 'fail timeout' : `fail exit ${status ?? error?.code ?? '?'}`;
      resolve({ ok: status === 0 && SUCCESS[action].includes(first.split(' ')[0]!), line });
    });
  });
}

/** What `services.start`, `services.stop` and `services.restart` answer. */
export type ServiceActionResult = { ok: true; line: string | null } | { ok: false; error: string; line: string | null };

export interface ServiceOptions {
  id: ServiceId;
  config: Config;
  /** app/Resources/parent_watch.py, run with `config.python`. */
  watcherScript: string;
  /** Before the watcher script: platform/index.ts `pythonFlags`. */
  pythonFlags?: string[];
  onStatus?: (view: ServiceView) => void;
  /** The listeners on a port that is not free; tests give a fake. */
  listeners?: (port: number) => Promise<Listener[]>;
  /** The record's remote `start_script`, ended when `signal` aborts; tests give a fake. */
  remote?: (host: string, script: string, action: RemoteAction, signal: AbortSignal) => Promise<RemoteReply>;
  /** Default the shell's own; tests give the other. */
  platform?: ShellPlatform;
  /** Multiplies every delay but the listen deadline; tests shorten them. */
  timeScale?: number;
  /** Multiplies the listen deadline alone, for the test that waits it out: a process starting slowly under load must not
   *  outlast a deadline the backoff tests shortened. */
  listenTimeScale?: number;
}

export class ServiceSupervisor extends ChildSupervisor<ServiceOptions, SlotState> {
  protected readonly name: ServiceId;
  protected readonly grace = SERVICE_TIMING.stop;
  private readonly platform: ShellPlatform;
  private lastFailure: string | null = null;
  private reachable: boolean | null = null;
  /** The remote `ensure`s still running; a halt aborts them. */
  private readonly ensures = new Set<AbortController>();
  /** Of the process last launched: its command, and whether parent_watch.py said that it cannot run it. */
  private command: { program: string; cannotRun: Promise<boolean> } | null = null;

  constructor(options: ServiceOptions) {
    super(options);
    this.name = options.id;
    this.scale = options.timeScale ?? 1;
    this.platform = options.platform ?? shellPlatform();
  }

  get id(): ServiceId { return this.name; }

  get record(): ServiceRecord {
    return this.config.services[this.id];
  }

  /** Whether this shell runs a process for the record: `ssh` and `local`, and for a voice record only the one in use. */
  get supervised(): boolean {
    return (this.record.mode === 'ssh' || this.record.mode === 'local') && this.inUse;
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

  /** `services.start`: starts the process unless it runs, then under `ssh` runs the remote `ensure` when there is a script;
   *  with its plug-in off, neither. */
  async begin(): Promise<ServiceActionResult> {
    if (!this.supervised) return { ok: false, error: 'not_supervised', line: null };
    if (this.pluginOff) return { ok: false, error: 'plugin_off', line: null };
    if (this.child === null && this.current.kind !== 'external') {
      this.backoff.reset();
      void this.startService();
    }
    return this.remote('ensure');
  }

  /** `services.stop`: stops the process, then under `ssh` runs the remote `stop` when there is a script. */
  async end(): Promise<ServiceActionResult> {
    if (!this.supervised) return { ok: false, error: 'not_supervised', line: null };
    await this.halt('user_stop');
    return this.remote('stop');
  }

  /** `services.restart`: `end`, then `begin`, which refuses with the plug-in off: then nothing is stopped either. */
  async again(): Promise<ServiceActionResult> {
    if (this.supervised && !this.pluginOff) await this.end();
    return this.begin();
  }

  private async remote(action: 'ensure' | 'stop'): Promise<ServiceActionResult> {
    const r = this.record;
    if (r.mode !== 'ssh' || r.start_script === '') return { ok: true, line: null };
    const abort = new AbortController();
    if (action === 'ensure') this.ensures.add(abort);
    let reply: RemoteReply;
    try {
      reply = await (this.options.remote ?? ((h, s, a, signal) => runRemote(h, s, a, this.platform, signal)))(r.ssh_host, r.start_script, action, abort.signal);
    } finally {
      this.ensures.delete(abort);
    }
    this.log(`remote ${this.id} ${action}: ${reply.line}`);
    if (reply.ok) return { ok: true, line: reply.line };
    // An ensure the user's stop or the quit aborted is no failure of the service.
    if (!abort.signal.aborted) {
      this.lastFailure = reply.line;
      this.changed();
    }
    return { ok: false, error: `${action}_failed`, line: reply.line };
  }

  protected ask(child: ChildProcess): void {
    child.kill('SIGTERM');
  }

  protected override halt(reason: string): Promise<void> {
    for (const ensure of this.ensures) ensure.abort();
    this.reachable = null;
    return super.halt(reason);
  }

  protected changed(): void { this.options.onStatus?.(this.view); }

  protected override setState(state: SlotState): void {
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
    const local = r.mode === 'local';
    if (!(await portAvailable(port))) {
      const ours = !local && ownSshListeners(await (this.options.listeners ?? ((p: number) => portListeners(p, this.platform)))(port), this.platform);
      if (gen !== this.generation) return;
      if (!ours) return this.setState({ kind: 'failed', reason: i18n.t('appMain:services.portInUse', { port }) });
      this.setState({ kind: 'external' });
      this.after(SERVICE_TIMING.externalRecheck, () => {
        if (gen === this.generation && this.current.kind === 'external') void this.startService();
      });
      return;
    }
    if (gen !== this.generation) return;
    if (local && r.cwd !== '' && !existsSync(r.cwd)) return this.setState({ kind: 'failed', reason: i18n.t('appMain:services.cwdMissing', { cwd: r.cwd }) });
    // argv as it is, no shell, on either platform. ExitOnForwardFailure ends ssh when it cannot listen, so a listening port
    // is a forward that works.
    const command = local ? r.command : tunnelArguments(r.ssh_host, port, this.platform);
    if (this.runCommand(command, local && r.cwd !== '' ? r.cwd : undefined)) this.runningOnceListening(r.url, port);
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

  /** Runs `command` under parent_watch.py, each output line appended to `<support>/logs/services.log`; false (and failed)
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
