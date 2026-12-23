// Starts agentd as C9 describes, probes /health until ready, restarts it after a crash with the backoff, and stops it on
// quit.
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { constants } from 'node:os';
import { join } from 'node:path';
import {
  agentdArguments, agentdEnv, Backoff, type ChildState, contractFailure, crashState, failureReason, HealthWatch, launchFailure, preflightFailure,
  restartDelay, sameState, stateText, systemProxyUrl, TIMING,
} from '../../common/agentd.ts';
import type { Failure } from '../../common/c3.ts';
import { type Config, launchAgentdDir } from '../../common/config.ts';
import { type Plugins, shellPlan } from '../../common/plugins.ts';
import { errorLineFailure, exitCause, running, spawnWithLog, stopChild } from '../child.ts';
import { appendLog, logPath, prepareLogs, recordError } from '../log.ts';
import { cliScript, hookScript } from '../../common/onboarding.ts';
import { writeAtomic } from '../files.ts';
import { settingsDefaulted } from '../packaged.ts';
import { agentdStopRequest, portOwnersCommand, shellPlatform } from '../platform/index.ts';
import { health } from './client.ts';
import type { UiLanguage } from '../../../../../protocol/i18n/language.mts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';
import type { LogSourceId } from '../../../../../protocol/ui-bridge/shell.mts';

/** Binds 127.0.0.1:port as agentd's server does (SO_REUSEADDR): a listener fails it, TIME_WAIT sockets do not. */
export function portAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => server.close(() => resolve(true)));
  });
}

/** Pids listening on the TCP port; empty when the command is missing or finds none. */
function portOwners(port: number): Promise<number[]> {
  const { file, args, pids } = portOwnersCommand(port);
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true }, (error, stdout) => resolve(error ? [] : pids(stdout)));
  });
}

const seconds = () => Date.now() / 1000;
/** Seconds between two /health probes beyond which the gap was a sleep: a probe waits TIMING.probeInterval and its reply up to 2 s. */
const PROBE_GAP = 5;

/** A finished command: its exit status (-1 when a signal ended it), its last stdout line and, when the status is not 0, the
 *  end of its stderr. */
export interface CommandResult { status: number; last: string; stderr: string }
export type Runner = (file: string, args: string[]) => Promise<CommandResult>;

function runToEnd(file: string, args: string[], env: Record<string, string | undefined>): Promise<CommandResult> {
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

export interface SupervisorOptions {
  config: Config;
  /** The agentd component's launcher, or app/Resources/agentd_launcher.py. */
  launcherScript: string;
  /** Before the launcher: platform/index.ts `pythonFlags`. */
  pythonFlags?: string[];
  /** Empty: agentd runs without a character. A function is asked again at each launch, with the config it launches with. */
  character: string | ((config: Config) => string);
  /** The config.json path, passed as `--privacy-config`; each launch passes `--settings-defaulted` while it carries the
   *  shell's defaults (packaged.ts `settingsDefaulted`). */
  privacyConfigPath?: string;
  /** LaunchContext `uiLanguage`, asked at each launch. */
  uiLanguage?: () => UiLanguage;
  /** config.json read again for each restart; throws when it does not load.
   *  Absent restarts with `config`. */
  reload?: () => Config;
  /** LaunchContext `componentIndex`: a packaged build's release index. */
  componentIndex?: string;
  /** The host manifest's `requires.C6`: a ready agentd reporting another `c6_contract` is stopped and failed. Absent without a
   *  host manifest. */
  c6Contract?: string;
  /** Seconds between checks of an agentd port held by another process; TIMING.portRecheck when absent. */
  portRecheck?: number;
  onStatus?: (state: ChildState) => void;
  /** /health's stage and degraded subsystems while starting, each time either changes;
   *  then, just after `running`, a null stage with the ready reply's degraded list. */
  onHealth?: (stage: string | null, degraded: string[]) => void;
  /** Electron `session.resolveProxy`, asked before each launch; absent: agentd keeps the inherited proxy variables. */
  resolveProxy?: (url: string) => Promise<string>;
}

export class AgentdSupervisor {
  private readonly options: SupervisorOptions;
  private config: Config;
  private readonly backoff = new Backoff(seconds);
  private current: ChildState = { kind: 'stopped' };
  private child: ChildProcess | null = null;
  // Bumped whenever the current process is abandoned; stale exit handlers, probes and timers compare against it.
  private generation = 0;
  private readonly quitReasons = new Map<number, { reason: string; logged: boolean }>();
  private startedAt = 0;
  /** The pid of the last process launched; it may still hold the port after its exit is reported. */
  private lastPid: number | undefined;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private stopping: Promise<void> | undefined;
  /** Counts stop and restart calls; a restart starts agentd only when no later one came while it was stopping. */
  private requests = 0;
  /** Set by stop: the shell is quitting, and nothing starts agentd again. */
  private ended = false;
  /** Set while `whileStopped` runs its work; a start waits for it. */
  private held: Promise<unknown> | undefined;

  constructor(options: SupervisorOptions) {
    this.options = options;
    this.config = options.config;
  }

  get state(): ChildState {
    return this.current;
  }

  /** The plug-ins of the config agentd last started with (or starts with next). */
  get plugins(): Plugins {
    return this.config.plugins;
  }

  /** agentd's pid while it is running. */
  get pid(): number | undefined {
    return this.current.kind === 'running' ? this.child?.pid : undefined;
  }

  start(): void {
    prepareLogs(this.config.supportDir);
    void this.startAgentd();
  }

  /** Stops agentd and starts it again with a fresh backoff and `reload`'s config; keeps it running when that throws. */
  restart(): Promise<void> {
    let config: Config;
    try {
      config = this.options.reload?.() ?? this.config;
    } catch (e) {
      appendLog(this.config.supportDir, 'companion', `restart backend: config.json unreadable: ${errorText(e)}`);
      return Promise.resolve();
    }
    const stopped = this.halt('restart'), request = this.requests;
    return stopped.then(() => {
      if (request !== this.requests) return;
      this.config = config;
      this.backoff.reset();
      void this.startAgentd();
    });
  }

  /** Stops agentd, runs `work` while nothing starts it, then starts it again as `restart` does, also when `work` throws. */
  async whileStopped<T>(work: () => Promise<T>): Promise<T> {
    const done = this.halt('wipe').then(work);
    this.held = done.catch(() => {});
    try {
      return await done;
    } finally {
      this.held = undefined;
      await this.restart();
    }
  }

  /** agentd's `--reset-local-data` (daemon/lifecycle.py reset_local_data) with the launcher and arguments agentd starts
   *  with; it does not stop agentd, `whileStopped` does. `run` stands in for the process in tests. */
  async resetLocalData(run?: Runner): Promise<CommandResult> {
    const env = await this.env();
    return (run ?? ((file, args) => runToEnd(file, args, env)))(this.config.python, [...this.arguments(), '--reset-local-data']);
  }

  /** agentdEnv with the system's proxy for the model services agentd and its kernels reach. */
  private async env(): Promise<Record<string, string | undefined>> {
    const resolved = await this.options.resolveProxy?.('https://api.anthropic.com') ?? '';
    return agentdEnv(this.config, process.env, systemProxyUrl(resolved));
  }

  /** The shell's quit: SIGTERM (on Windows: closing agentd's stdin), then SIGKILL after 6 s; resolves once agentd is
   *  stopped. No start or restart launches it again. */
  stop(): Promise<void> {
    this.ended = true;
    return this.halt('companion_exit');
  }

  /** `end` is the state once agentd is stopped. */
  private halt(reason: string, end: ChildState = { kind: 'stopped' }): Promise<void> {
    this.requests += 1;
    this.stopping ??= this.stopNow(reason, end).finally(() => { this.stopping = undefined; });
    return this.stopping;
  }

  private log(line: string): void {
    appendLog(this.config.supportDir, 'supervisor', line);
  }

  private setState(state: ChildState): void {
    if (sameState(this.current, state)) return;
    this.current = state;
    this.log(`STATUS agentd=${stateText(state)}`);
    this.options.onStatus?.(state);
  }

  private after(secs: number, fn: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      fn();
    }, secs * 1000);
    this.timers.add(timer);
  }

  private arguments(): string[] {
    const character = typeof this.options.character === 'string' ? this.options.character : this.options.character(this.config);
    const privacyConfigPath = this.options.privacyConfigPath;
    return agentdArguments(this.config, { pythonFlags: this.options.pythonFlags, launcherScript: this.options.launcherScript,
      parentPid: process.pid, character, privacyConfigPath,
      settingsDefaulted: privacyConfigPath !== undefined && settingsDefaulted(privacyConfigPath), platform: shellPlatform(),
      ...(this.options.uiLanguage && { uiLanguage: this.options.uiLanguage() }),
      uid: process.getuid?.() ?? 0, ...(this.options.componentIndex !== undefined && { componentIndex: this.options.componentIndex }) });
  }

  private async startAgentd(): Promise<void> {
    if (this.held) await this.held;
    if (this.ended) return;
    const failure = preflightFailure(this.config);
    if (failure !== null) return this.setState(failure);
    const gen = this.generation, port = this.config.agentdPort;
    if (!(await portAvailable(port))) {
      if (gen !== this.generation) return;
      // The agentd launched last can still hold the port just after its exit is reported.
      const last = this.lastPid;
      if (last !== undefined && (await portOwners(port)).includes(last)) {
        if (gen === this.generation) this.handleCrash();
        return;
      }
      if (gen !== this.generation) return;
      this.setState({ kind: 'portInUse' });
      this.after(this.options.portRecheck ?? TIMING.portRecheck, () => {
        if (gen === this.generation && this.current.kind === 'portInUse') void this.startAgentd();
      });
      return;
    }
    const env = await this.env();
    if (gen !== this.generation) return;
    const args = this.arguments();
    this.writeBinScripts();
    if (!(await this.launch(this.config.python, args, env, 'agentd'))) return;
    // The watch runs on seconds this launch was probed: a gap between two probes longer than one ever takes is a system
    // sleep, in which neither agentd nor the shell ran.
    const launchGen = this.generation, watch = new HealthWatch(0);
    let stage: string | null = null, degraded: string[] = [], awake = 0, read = seconds();
    const probe = async () => {
      const reply = await health(port);
      if (launchGen !== this.generation) return;
      const now = seconds();
      awake += Math.min(now - read, PROBE_GAP);
      read = now;
      const step = watch.observe(reply, awake);
      if (step.action === 'ready') {
        const required = this.options.c6Contract;
        const mismatch = reply.kind === 'ready' && required !== undefined ? contractFailure(reply.c6Contract, required) : null;
        if (mismatch !== null) {
          void this.halt('contract_mismatch', mismatch);
          return;
        }
        this.setState({ kind: 'running' });
        // After `running`: a state change clears the stage and degraded already reported for this run.
        if (reply.kind === 'ready') this.options.onHealth?.(null, reply.degraded);
        return;
      }
      if (reply.kind === 'starting' && (reply.stage !== stage || reply.degraded.join('\n') !== degraded.join('\n'))) {
        stage = reply.stage;
        degraded = reply.degraded;
        this.options.onHealth?.(stage, degraded);
      }
      if (step.action === 'kill') {
        this.log(`KILL agentd reason=${step.reason}`);
        // The exit handler then goes through handleCrash, so the restart waits until the port is released.
        this.child?.kill('SIGKILL');
        return;
      }
      if (step.stage !== undefined) this.log(`agentd stage=${step.stage}`);
      this.after(TIMING.probeInterval, () => void probe());
    };
    void probe();
  }

  /** onboarding.ts `hookScript` (only with `hooks` in the plan) and `cliScript` (only with 外部智能体接入 on) in `<support>/bin`,
   *  the fixed paths users' hook and MCP settings run, for this launch's agentd; deleted while their condition is off. */
  private writeBinScripts(): void {
    const dir = join(this.config.supportDir, 'bin'), flags = this.options.pythonFlags ?? [], agentd = launchAgentdDir(this.config);
    const scripts = [
      { on: shellPlan(this.config.plugins).has('hooks'), ...hookScript(this.config.python, flags, agentd, shellPlatform()) },
      { on: this.config.plugins.external_access, ...cliScript(this.config.python, flags, agentd, this.config.agentdStateDir, dir, shellPlatform()) },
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

  /** Spawns with stdout and stderr appended to the log of `log`; false (and failed) when it cannot. */
  private async launch(executable: string, args: string[], env: Record<string, string | undefined>, log: LogSourceId): Promise<boolean> {
    this.setState({ kind: 'starting' });
    this.generation += 1;
    const gen = this.generation;
    const began = performance.now();
    const output = logPath(this.config.supportDir, log);
    let logStart = 0;
    const child = spawnWithLog(output, (fd, size) => {
      logStart = size;
      return spawn(executable, args,
        { env, windowsHide: true, stdio: [agentdStopRequest() === 'stdin' ? 'pipe' : 'ignore', fd, fd] });
    });
    if (typeof child === 'string') {
      this.setState({ kind: 'failed', reason: child });
      return false;
    }
    this.startedAt = began;
    // Ending the pipe of an agentd that has just exited fails with EPIPE, which unhandled would end the shell.
    child.stdin?.on('error', () => {});
    this.child = child;
    const spawned = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      child.once('spawn', () => resolve(null));
      child.once('error', resolve);
    });
    if (spawned !== null) {
      if (this.child === child) this.child = null;
      if (gen === this.generation) this.setState({ kind: 'failed', reason: launchFailure(spawned.code, executable) });
      return false;
    }
    child.once('exit', (code, signal) => {
      const quit = this.quitReasons.get(gen);
      this.quitReasons.delete(gen);
      const how = signal !== null ? `signal=${constants.signals[signal] ?? signal}` : `status=${code}`;
      const outcome = quit !== undefined ? `closed(quit) child=agentd reason=${quit.reason}` : `exit child=agentd ${how}`;
      const found = quit === undefined ? exitCause(output, logStart) : null;
      // A signal's end leaves agentd's last output unrelated to it, unless that is agentd's own error line.
      const cause = signal !== null && found !== null && errorLineFailure(found) === null ? null : found;
      if (quit?.logged !== true) {
        this.log(`${outcome} runtime=${((performance.now() - began) / 1000).toFixed(3)}s${cause === null ? '' : ` cause=${cause.split('\n').at(-1)}`}`);
      }
      // agentd ends with its own `error: <code>: <detail>` only when a restart cannot help; its state carries that code.
      const refused = cause !== null ? errorLineFailure(cause) : null;
      if (quit === undefined && refused === null) {
        recordError(this.config.supportDir, { component: 'agentd', code: 'agentd_exit', message: how, ...(cause !== null && { detail: cause }) });
      }
      if (gen !== this.generation) return;
      // Ends the health probe, which would otherwise count this crash again at its deadline.
      this.generation += 1;
      this.child = null;
      if (refused !== null) {
        this.setState({ kind: 'failed', reason: failureReason(refused.code), ...refused });
        return;
      }
      this.handleCrash({ code: 'agentd_exit', ...(cause !== null && { detail: cause }) });
    });
    this.lastPid = child.pid;
    this.backoff.recordStart();
    return gen === this.generation;
  }

  private handleCrash(cause?: Failure): void {
    const next = crashState(this.backoff.recordCrash(), cause), wait = restartDelay(next);
    this.setState(next);
    if (wait === null) return;
    const gen = this.generation;
    this.after(wait, () => {
      if (gen === this.generation) void this.startAgentd();
    });
  }

  private async stopNow(reason: string, end: ChildState): Promise<void> {
    const child = this.child;
    const live = child !== null && running(child);
    // Cancels probes and retries before waiting for the process.
    if (live) this.quitReasons.set(this.generation, { reason, logged: false });
    const gen = this.generation;
    this.generation += 1;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    if (child !== null && live) {
      await stopChild(child, () => { if (agentdStopRequest() === 'stdin') child.stdin?.end(); else child.kill('SIGTERM'); }, TIMING.agentdStop * 1000);
    }
    const quit = this.quitReasons.get(gen);
    if (quit !== undefined && !quit.logged) {
      this.log(`closed(quit) child=agentd reason=${quit.reason} runtime=${((performance.now() - this.startedAt) / 1000).toFixed(3)}s`);
      quit.logged = true;
    }
    this.child = null;
    this.setState(end);
  }
}
