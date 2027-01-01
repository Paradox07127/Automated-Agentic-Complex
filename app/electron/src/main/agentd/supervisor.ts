// What the supervisors of the child processes share, and agentd's: started as C9 describes, /health probed while it runs.
import { type ChildProcess, spawn, type SpawnOptions } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { constants } from 'node:os';
import { join } from 'node:path';
import {
  agentdArguments, agentdEnv, Backoff, type ChildState, crashState, failedState, HealthWatch, launchFailure,
  proxyVariables, restartDelay, stateText, systemProxyUrl, TIMING,
} from '../../common/agentd.ts';
import type { Config } from '../../common/config.ts';
import { followed, type Plugins, shellPlan } from '../../common/plugins.ts';
import { errorLineFailure, exitCause, running, spawnWithLog, stopChild, tracebackLink } from '../child.ts';
import { appendLog, logPath, recordError, slip } from '../log.ts';
import { crashOf } from '../native-crash.ts';
import type { Link } from '../../../../../protocol/errors/fault.ts';
import { cliScript, hookScript } from '../../common/onboarding.ts';
import { writeAtomic } from '../files.ts';
import type { ToolResult } from '../ops/context.ts';
import { settingsDefaulted } from '../packaged.ts';
import { portListeners, shellPlatform, traits } from '../platform/index.ts';
import { health } from './client.ts';
import type { UiLanguage } from '../../../../../protocol/i18n/language.mts';
import type { LogSourceId, ServiceId } from '../../../../../protocol/ui-bridge/shell.mts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';
import { codeFault, memoryCause } from '../../../../../protocol/errors/fault.ts';

const seconds = () => Date.now() / 1000;
/** Seconds between two /health probes beyond which the gap was a sleep: a probe waits TIMING.probeInterval and its reply up to 2 s. */
const PROBE_GAP = 5;
/** The same once agentd was ready: a probe and its reply each wait up to TIMING.watchInterval. */
const WATCH_GAP = 2 * TIMING.watchInterval + 5;

function runToEnd(file: string, args: string[], env: Record<string, string | undefined>): Promise<ToolResult> {
  return new Promise((resolve, reject) => {
    // stdin stays open: on Windows the launcher stops agentd once it ends.
    const child = spawn(file, args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.on('error', () => {});
    let out = '', err = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => { out += d; });
    child.stderr.setEncoding('utf8').on('data', (d: string) => { err = (err + d).slice(-8192); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ status: code ?? -1, last: out.trimEnd().split(/\r?\n/).at(-1) ?? '', stderr: code === 0 ? '' : err }));
  });
}

interface ChildOptions<C> {
  config: C;
  /** config.json read again for each restart; throws when it does not load.
   *  Absent restarts with `config`. */
  reload?: () => C;
}

/** One child process with its state, log lines, backoff and stop. */
export abstract class ChildSupervisor<O extends ChildOptions<C>, C extends { supportDir: string } = Config> {
  protected readonly options: O;
  protected config: C;
  protected readonly backoff = new Backoff(seconds);
  protected current: ChildState = { kind: 'stopped' };
  protected child: ChildProcess | null = null;
  /** The size of its log when it started. */
  protected logStart = 0;
  /** Of the child last launched; `asked` is why the shell ended it. */
  protected run: { asked: string | null } = { asked: null };
  /** The process that ended last, for its error record; `up`: the seconds it ran. */
  protected gone: { pid?: number; up?: number } = {};
  /** Bumped whenever the current process is abandoned; exit handlers and probes of an earlier one compare against it. */
  protected generation = 0;
  private readonly portChecks = new Map<number, Promise<boolean>>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  protected stopping: Promise<void> | undefined;
  /** Counts stop and restart calls; a restart starts the child only when no later one came while it was stopping. */
  protected requests = 0;
  /** Set by stop: the shell is quitting, and nothing starts the child again. */
  protected ended = false;
  protected abstract readonly name: LogSourceId | ServiceId;
  /** Seconds from ask() to SIGKILL. */
  protected abstract readonly grace: number;
  /** Seconds times this in after(). */
  protected scale = 1;

  constructor(options: O) {
    this.options = options;
    this.config = options.config;
  }

  /** `current` changed. */
  protected abstract changed(): void;
  protected abstract startChild(): void;
  /** Asks `child` to stop. */
  protected abstract ask(child: ChildProcess, reason: string): void;
  /** Whether `found` (exitCause) is why a run the shell did not end exited. */
  protected explains(_found: string, _how: string): boolean { return true; }
  /** The state after an exit, null when it sets it itself later; `cause` is exitCause's when it explains it; `where`: native-crash.ts
   *  crashOf. */
  protected abstract exited(code: number | null, signal: NodeJS.Signals | null, how: string, cause: string | null,
    where: () => Promise<Link | null>): ChildState | null;

  get state(): ChildState { return this.current; }
  get pid(): number | undefined { return this.current.kind === 'running' ? this.child?.pid : undefined; }

  start(): void { this.startChild(); }

  /** Stops it and starts it again with a fresh backoff and `next` or `reload`'s config; false, and it keeps running, when that throws. */
  restart(next?: C): Promise<boolean> {
    let config: C;
    try {
      config = next ?? this.options.reload?.() ?? this.config;
    } catch (e) {
      appendLog(this.config.supportDir, 'companion', `restart ${this.name}: config.json unreadable: ${errorText(e)}`);
      return Promise.resolve(false);
    }
    const stopped = this.halt('restart'), request = this.requests;
    // Before the wait: a start asked for while the child stops comes first and launches with it.
    this.config = config;
    return stopped.then(() => {
      if (request === this.requests) {
        this.backoff.reset();
        this.startChild();
      }
      return true;
    });
  }

  /** The shell's quit; resolves once the child is stopped. No start or restart launches it again. */
  stop(): Promise<void> {
    this.ended = true;
    return this.halt('companion_exit');
  }

  /** SIGKILLs the child; its exit then goes through the backoff like any crash. */
  kill(reason: string): void {
    if (!this.child || !running(this.child)) return;
    this.log(`KILL ${this.name} reason=${reason}`);
    this.child.kill('SIGKILL');
  }

  /** `end` is the state once the child is stopped. */
  protected halt(reason: string, end: ChildState = { kind: 'stopped' }): Promise<void> {
    this.requests += 1;
    this.stopping ??= this.stopNow(reason, end).finally(() => { this.stopping = undefined; });
    return this.stopping;
  }

  protected log(line: string): void {
    appendLog(this.config.supportDir, 'supervisor', line);
  }

  protected setState(state: ChildState): void {
    if (stateText(this.current) === stateText(state)) return;
    this.current = state;
    this.log(`STATUS ${this.name}=${stateText(state)}`);
    this.changed();
  }

  /** Overlapping starts of this child must not mistake their own temporary listener for another process. */
  protected portAvailable(port: number): Promise<boolean> {
    const checking = this.portChecks.get(port);
    if (checking) return checking;
    const free = new Promise<boolean>((resolve) => {
      const server = createServer();
      server.once('error', () => resolve(false));
      server.listen({ host: '127.0.0.1', port, exclusive: true }, () => server.close(() => resolve(true)));
    }).finally(() => { this.portChecks.delete(port); });
    this.portChecks.set(port, free);
    return free;
  }

  /** Dropped by a stop. */
  protected after(secs: number, fn: () => void): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      fn();
    }, secs * 1000 * this.scale);
    this.timers.add(timer);
    return timer;
  }

  /** Sets `state`, after a crash its backoff or trip, whose next start follows unless another start comes first. */
  protected crashed(state: ChildState): void {
    this.setState(state);
    const wait = restartDelay(state), gen = this.generation;
    if (wait !== null) this.after(wait, () => { if (gen === this.generation) this.startChild(); });
  }

  /** Spawns with stderr, and stdout unless it is a pipe, appended to the child's log; null (and failed) when it cannot. */
  protected launch(executable: string, args: string[], options: SpawnOptions = {}, stdin: 'ignore' | 'pipe' = 'ignore', stdout?: 'pipe'): ChildProcess | null {
    this.setState({ kind: 'starting' });
    const output = logPath(this.config.supportDir, this.name as LogSourceId);
    const child = spawnWithLog(output, (fd, size) => {
      this.logStart = size;
      return spawn(executable, args, { ...options, windowsHide: true, stdio: [stdin, stdout ?? fd, fd] });
    });
    if (typeof child === 'string') {
      this.setState({ kind: 'failed', reason: child });
      return null;
    }
    return this.follow(child, executable, () => exitCause(output, this.logStart));
  }

  /** Follows `child`, just spawned from `executable`, to its exit, whose cause `causeOf` reads; null (and failed) when it did
   *  not start. */
  protected follow(child: ChildProcess, executable: string, causeOf: () => string | null): ChildProcess | null {
    const gen = this.generation += 1, began = performance.now();
    if (child.pid === undefined) {
      // spawn reports ENOENT and EACCES asynchronously with no pid.
      child.once('error', (e: NodeJS.ErrnoException) => {
        if (gen === this.generation) this.setState({ kind: 'failed', reason: launchFailure(e.code, executable) });
      });
      return null;
    }
    const run: typeof this.run = this.run = { asked: null };
    this.child = child;
    this.backoff.recordStart();
    child.once('exit', (code, signal) => {
      this.child = null;
      const how = signal !== null ? `signal=${constants.signals[signal] ?? signal}` : `status=${code}`;
      const found = run.asked === null ? causeOf() : null;
      const cause = found !== null && this.explains(found, how) ? found : null;
      this.log(`${run.asked !== null ? `closed(quit) child=${this.name} reason=${run.asked}` : `exit child=${this.name} ${how}`}`
        + ` runtime=${((performance.now() - began) / 1000).toFixed(3)}s${cause === null ? '' : ` cause=${cause.split('\n').at(-1)}`}`);
      if (gen !== this.generation) return;
      this.generation += 1;
      this.gone = { pid: child.pid!, up: Math.round((performance.now() - began) / 1000) };
      const state = this.exited(code, signal, how, cause, () => crashOf(shellPlatform(), executable, { pid: child.pid!, signal,
        log: logPath(this.config.supportDir, this.name as LogSourceId), from: this.logStart }));
      if (state !== null) this.crashed(state);
    });
    return child;
  }

  private async stopNow(reason: string, end: ChildState): Promise<void> {
    const child = this.child;
    // Cancels probes and retries before waiting for the process.
    this.generation += 1;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    if (child !== null) {
      this.run.asked ??= reason;
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      await stopChild(child, () => this.ask(child, reason), this.grace * 1000);
      await exited;
    }
    this.setState(end);
  }
}

export interface SupervisorOptions extends ChildOptions<Config> {
  onStatus?: (state: ChildState) => void;
  /** LaunchContext `serverScript`. */
  serverScript?: string;
  /** Before the script: platform/index.ts `pythonFlags`. */
  pythonFlags?: string[];
  /** Empty: agentd runs without a character. A function is asked again at each launch, with the config it launches with. */
  character: string | ((config: Config) => string);
  /** The config.json path, passed as `--privacy-config`; each launch passes `--settings-defaulted` while it carries the
   *  shell's defaults (packaged.ts `settingsDefaulted`). */
  privacyConfigPath?: string;
  /** LaunchContext `uiLanguage`, asked at each launch. */
  uiLanguage?: () => UiLanguage;
  /** The version with which agentd names the app to web sites. */
  appVersion?: string;
  /** The build agentd's error records name (common/report.ts). */
  build?: string;
  /** LaunchContext `componentIndex`: a packaged build's release index. */
  componentIndex?: string;
  /** Seconds between checks of an agentd port held by another process; TIMING.portRecheck when absent. */
  portRecheck?: number;
  /** Electron `session.resolveProxy`, asked before each launch and while agentd runs; absent: agentd keeps the inherited proxy
   *  variables. */
  resolveProxy?: (url: string) => Promise<string>;
  /** `PUT /network/proxies`; whether the running agentd took them. */
  putProxies?: (proxies: Record<string, string>) => Promise<boolean>;
}

export class AgentdSupervisor extends ChildSupervisor<SupervisorOptions> {
  protected readonly name = 'agentd';
  protected readonly grace = TIMING.agentdStop;
  /** The pid of the last process launched; it may still hold the port after its exit is reported. */
  private lastPid: number | undefined;
  /** Set while `whileStopped` runs its work; a start waits for it. */
  private held: Promise<unknown> | undefined;
  /** The shell is ending the current process because it stopped answering. */
  private unresponsive = false;
  /** Ended by the shell because its start took too long. */
  private late = false;
  /** The proxy variables the running agentd has, as JSON. */
  private proxies = '';

  /** The config agentd last started with (or starts with next). */
  get running(): Config {
    return this.config;
  }

  /** During a restart the old process is still running, but cannot take the next character's state. */
  get ready(): boolean {
    return this.state.kind === 'running' && !this.stopping && !this.unresponsive;
  }

  /** Its start or restart is under way; not while it waits for a next try after a failure. */
  get coming(): boolean {
    return this.stopping !== undefined || this.state.kind === 'starting' || this.state.kind === 'stopped';
  }

  get plugins(): Plugins {
    return this.config.plugins;
  }

  /** agentd has read config.json's `plugins` (`saved`) again. */
  takeSwitches(saved: Record<string, unknown> | null): void {
    this.config = { ...this.config, plugins: followed(this.config.plugins, saved) };
    this.writeBinScripts();
  }

  /** agentd speaks through the engine and the address of `saved` now. */
  takeVoice(saved: Config): void {
    const { tts_api, tts_openai, tts_breeze } = saved.services;
    this.config = { ...this.config, voiceProvider: saved.voiceProvider, services: { ...this.config.services, tts_api, tts_openai, tts_breeze } };
  }

  protected changed(): void { this.options.onStatus?.(this.current); }

  protected startChild(): void {
    const gen = this.generation;
    this.startAgentd().catch((e: unknown) => {
      slip(e);
      this.log(`agentd not launched: ${errorText(e)}`);
      if (gen === this.generation) this.crashed(crashState(this.backoff.recordCrash(), { code: 'agentd_exit', detail: errorText(e) }));
    });
  }

  /** On Windows agentd stops when its stdin ends. */
  protected ask(child: ChildProcess): void {
    if (traits().agentdStopsByStdin) child.stdin?.end();
    else child.kill('SIGTERM');
  }

  /** Stops agentd, runs `work` while nothing starts it, then starts it again as `restart` does, also when `work` throws, and with
   *  the config it ran with when config.json cannot be read. */
  async whileStopped<T>(work: () => Promise<T>): Promise<T> {
    const done = this.halt('wipe').then(work);
    this.held = done.catch(() => {});
    try {
      return await done;
    } finally {
      this.held = undefined;
      if (!await this.restart()) await this.restart(this.config);
    }
  }

  /** agentd's `--reset-local-data` (daemon/lifecycle.py reset_local_data) with the launcher and arguments agentd starts
   *  with; it does not stop agentd, `whileStopped` does. */
  async resetLocalData(): Promise<ToolResult> {
    return runToEnd(this.config.python, [...this.arguments(), '--reset-local-data'], await this.env());
  }

  /** agentdEnv with the app's version, and the system's proxy for the model services agentd and its kernels reach. */
  private async env(): Promise<Record<string, string | undefined>> {
    const resolved = await this.options.resolveProxy?.('https://api.anthropic.com') ?? '';
    return agentdEnv(this.config, { ...process.env, AAC_APP_VERSION: this.options.appVersion, AAC_APP_BUILD: this.options.build }, systemProxyUrl(resolved));
  }

  /** Gives the running agentd the system's proxy when it is not the one it has. */
  private async followProxy(): Promise<void> {
    const gen = this.generation;
    if (this.state.kind !== 'running') return;
    const proxies = proxyVariables(await this.env()), key = JSON.stringify(proxies);
    if (gen !== this.generation || key === this.proxies || !await this.options.putProxies?.(proxies)) return;
    if (gen === this.generation) this.proxies = key;
  }

  private checkProxy(gen: number): void {
    this.after(TIMING.proxyCheck, () => {
      if (gen === this.generation) void this.followProxy().finally(() => this.checkProxy(gen));
    });
  }

  private arguments(): string[] {
    const character = typeof this.options.character === 'string' ? this.options.character : this.options.character(this.config);
    const privacyConfigPath = this.options.privacyConfigPath;
    return agentdArguments(this.config, { pythonFlags: this.options.pythonFlags, serverScript: this.options.serverScript,
      parentPid: process.pid, character, privacyConfigPath,
      settingsDefaulted: privacyConfigPath !== undefined && settingsDefaulted(privacyConfigPath), platform: shellPlatform(),
      ...(this.options.uiLanguage && { uiLanguage: this.options.uiLanguage() }),
      uid: process.getuid?.() ?? 0, ...(this.options.componentIndex !== undefined && { componentIndex: this.options.componentIndex }) });
  }

  private async startAgentd(): Promise<void> {
    if (this.held) await this.held;
    if (this.ended) return;
    try {
      // agentd reads config.json itself: the shell goes by the same file, after a crash too.
      this.config = this.options.reload?.() ?? this.config;
    } catch { /* unreadable: agentd runs no plug-in and asks for a restart once it reads (commands/settings.ts) */ }
    const gen = this.generation, port = this.config.agentdPort;
    let free = await this.portAvailable(port);
    if (gen !== this.generation) return;
    if (!free) {
      // The agentd launched last can still hold the port just after its exit is reported.
      const last = this.lastPid, holders = await portListeners(port);
      if (last !== undefined && holders.includes(last)) {
        if (gen === this.generation) this.crashed(crashState(this.backoff.recordCrash()));
        return;
      }
      // It may also have let the port go since the check.
      free = !holders.length && await this.portAvailable(port);
      if (gen !== this.generation) return;
    }
    if (!free) {
      this.setState({ kind: 'portInUse' });
      this.after(this.options.portRecheck ?? TIMING.portRecheck, () => this.startChild());
      return;
    }
    const env = await this.env();
    if (gen !== this.generation) return;
    this.proxies = JSON.stringify(proxyVariables(env));
    this.writeBinScripts();
    const child = this.launch(this.config.python, this.arguments(), { env }, traits().agentdStopsByStdin ? 'pipe' : 'ignore');
    if (child === null) return;
    this.lastPid = child.pid;
    this.unresponsive = this.late = false;
    // Ending the pipe of an agentd that has just exited fails with EPIPE, which unhandled would end the shell.
    child.stdin?.on('error', () => {});
    // The watch runs on seconds this launch was probed: a gap between two probes longer than one ever takes is a system
    // sleep or a stopped shell, in which no answer could be read.
    const launchGen = this.generation, watch = new HealthWatch();
    let awake = 0, read = seconds();
    const probe = async () => {
      const patience = TIMING.watchInterval * this.scale, longest = watch.ready ? WATCH_GAP : PROBE_GAP;
      const reply = watch.ready ? await health(port, patience, patience) : await health(port);
      if (launchGen !== this.generation) return;
      const now = seconds(), gap = Math.max(0, now - read);
      awake += Math.min(gap, longest);
      read = now;
      const step = watch.observe(reply, awake, gap > longest);
      if (step.action === 'ready') {
        this.setState({ kind: 'running' });
        this.checkProxy(launchGen);
      } else if (step.action === 'kill') {
        if (watch.ready) this.endUnresponsive(child, step.reason);
        else {
          this.late = true;
          this.kill(step.reason);
        }
        return;
      } else if (step.stage !== undefined) this.log(`agentd stage=${step.stage}`);
      this.after(watch.ready ? TIMING.watchInterval : TIMING.probeInterval, () => void probe());
    };
    void probe();
  }

  /** Asks before the SIGKILL as a stop does, for an agentd that can still end its sessions; the exit goes through the backoff as
   *  a crash, unless a stop or restart comes first. */
  private endUnresponsive(child: ChildProcess, reason: string): void {
    this.unresponsive = true;
    this.log(`KILL ${this.name} reason=${reason}`);
    void stopChild(child, () => this.ask(child), this.grace * 1000 * this.scale);
  }

  /** onboarding.ts `hookScript` and `cliScript` in `<support>/bin`, the fixed paths users' hook and MCP settings run, for this
   *  launch's agentd. The first is deleted without `hooks` in the plan; the second, once written with 外部智能体接入 on, stays, as the
   *  settings of other tools still run it, and says while it is off that it is. */
  private writeBinScripts(): void {
    const dir = join(this.config.supportDir, 'bin'), flags = this.options.pythonFlags ?? [], agentd = this.config.agentdDir;
    const cli = cliScript(this.config.python, flags, agentd, this.config.agentdStateDir, shellPlatform());
    const scripts = [
      { on: shellPlan(this.config.plugins).has('hooks'), ...hookScript(this.config.python, flags, agentd, shellPlatform()) },
      { on: this.config.plugins.external_access || existsSync(join(dir, cli.name)), ...cli },
    ];
    for (const { on, name, text: script } of scripts) {
      const path = join(dir, name);
      if (!on) {
        try {
          if (existsSync(path)) unlinkSync(path);
        } catch (e) {
          this.log(`${name} not deleted: ${errorText(e)}`);
        }
        continue;
      }
      try {
        if (existsSync(path) && readFileSync(path, 'utf8') === script) continue;
        mkdirSync(dir, { recursive: true });
        writeAtomic(path, script, 0o755);
      } catch (e) {
        this.log(`${name} not written: ${errorText(e)}`);
      }
    }
  }

  /** Its last output has nothing to do with a signal's end. */
  protected override explains(found: string, how: string): boolean {
    return !how.startsWith('signal=') || errorLineFailure(found) !== null;
  }

  protected exited(code: number | null, signal: NodeJS.Signals | null, message: string, cause: string | null): ChildState {
    if (this.unresponsive) {
      recordError(this.config.supportDir, { component: 'agentd', code: 'agentd_unresponsive', message: `no /health answer for ${TIMING.watchTimeout} s: ${message}`, ...this.gone, fault: { cause: 'timed_out' } });
      return crashState(this.backoff.recordCrash(), { code: 'agentd_unresponsive' });
    }
    // agentd ends with its own `error: <code>: <detail>` only when a restart cannot help; its state carries that code.
    const refused = cause !== null ? errorLineFailure(cause) : null;
    if (refused !== null) {
      recordError(this.config.supportDir, { component: 'agentd', code: 'startup_failed', message: `agentd ${refused.code}`, ...(refused.detail !== undefined && { detail: refused.detail }),
        stage: 'startup', fault: codeFault(refused.code) });
      return failedState(refused);
    }
    const detail = cause !== null ? { detail: cause } : {};
    if (this.late) recordError(this.config.supportDir, { component: 'agentd', code: 'startup_failed', message: 'agentd startup_timeout', stage: 'startup', ...this.gone, fault: codeFault('startup_timeout') });
    // It ends with 0 after an orderly stop; what it recorded itself, with its place, ends in this note of its main().
    else if (code !== 0 && !cause?.endsWith('(in agentd-error.jsonl)')) {
      // Without a cause a signal ended it, which no traceback before explains.
      const link = cause === null ? null : tracebackLink(logPath(this.config.supportDir, 'agentd'), this.logStart);
      recordError(this.config.supportDir, { component: 'agentd', code: 'agentd_exit', message, ...detail, exit: signal ?? code ?? undefined, ...this.gone,
        fault: { cause: memoryCause(cause ?? '') ?? 'crashed', ...(link !== null && { errors: [link] }) } });
    }
    return crashState(this.backoff.recordCrash(), { code: 'agentd_exit', ...detail });
  }
}
