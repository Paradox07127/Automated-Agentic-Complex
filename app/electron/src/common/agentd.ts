// agentd's supervision:
// the states, the restart backoff, the health deadlines and the C9 command line. Processes and timers are src/main's.
import errors from '../../../../protocol/errors/errors.json' with { type: 'json' };
import type { FailureTable } from '../../../../protocol/errors/errors.generated.ts';
import type { Failure } from './c3.ts';
import type { AgentdApi } from './c6.ts';
import { componentStoreDir, type Config, firstMissingFrom, launchAgentdDir, serviceInUse } from './config.ts';
import { i18n } from './i18n.ts';
import { PLUGIN_IDS } from './plugins.ts';
import { firstVoice, type SettingValue, voiceUnset } from './settings.ts';
import type { UiLanguage } from '../../../../protocol/i18n/language.mts';
import { SERVICE_IDS, type ShellPlatform } from '../../../../protocol/ui-bridge/shell.mts';

/** `code` and `detail` (protocol/errors/README.md) say why it crashed or failed, where known; `retryAt` (ms since the
 *  epoch) is when a crash loop's next start is due. */
export type ChildState =
  | { kind: 'stopped' } | { kind: 'starting' } | { kind: 'running' } | { kind: 'portInUse' }
  | { kind: 'backoff'; seconds: number; code?: string; detail?: string }
  | { kind: 'failed'; reason: string; code?: string; detail?: string; retryAt?: number };

const FAILURES = new Map((errors as FailureTable).errors.map((e) => [e.code as string, e]));

/** `code` is one of protocol/errors/errors.json's. */
export const knownFailure = (code: string): boolean => FAILURES.has(code);

/** The reason of `code` in protocol/errors/errors.json (its words in the display language, protocol/i18n `errors`), or of
 *  `generic` for a code the table lacks. */
export function failureReason(code: string, generic = code): string {
  const entry = FAILURES.get(code) ?? FAILURES.get(generic);
  return entry ? i18n.t(`errors:${entry.code}.reason`) : code;
}

/** The failed state of `failure`, its `reason` failureReason's. */
export function failedState(failure: Failure, generic = failure.code): ChildState {
  return { kind: 'failed', reason: failureReason(failure.code, generic), code: failure.code,
    ...(failure.detail !== undefined && { detail: failure.detail }) };
}

/** As in companion.log's `STATUS agentd=<state>` lines. */
export function stateText(s: ChildState): string {
  switch (s.kind) {
    case 'backoff': return `backoff(${s.seconds})`;
    case 'failed': return `failed(${s.reason})`;
    default: return s.kind;
  }
}

export function sameState(a: ChildState, b: ChildState): boolean {
  return stateText(a) === stateText(b);
}

/** Seconds. */
export const TIMING = {
  /** agentd is killed after this long without any /health answer, starting or ready. */
  healthTimeout: 15,
  /** agentd is killed when it is not ready this long after launch, even while it answers starting. */
  readyTimeout: 90,
  /** Between checks of an agentd port held by another process. */
  portRecheck: 30,
  /** Between /health probes while agentd starts: `running` follows ready by half of it on average. */
  probeInterval: 0.05,
  /** agentd's SIGTERM cleanup stops its session process groups in up to 5 s; SIGKILL before that orphans them. */
  agentdStop: 6,
} as const;

type BackoffDecision = { retry: number } | 'tripped';

export class Backoff {
  static readonly window = 300;
  static readonly crashLimit = 5;
  static readonly stableRun = 60;
  /** Between starts once it tripped: nothing gives up for good. */
  static readonly trippedRetry = 60;

  /** Delay in seconds before the restart that follows the n-th consecutive crash (n >= 1). */
  static delay(n: number): number {
    return n >= 6 ? 30 : 2 ** (n - 1);
  }

  private consecutive = 0;
  private crashTimes: number[] = [];
  private lastStart: number | undefined;
  private readonly clock: () => number;

  /** `clock` is in seconds. */
  constructor(clock: () => number) {
    this.clock = clock;
  }

  recordStart(): void {
    this.lastStart = this.clock();
  }

  recordCrash(): BackoffDecision {
    const now = this.clock();
    if (this.lastStart !== undefined && now - this.lastStart >= Backoff.stableRun) this.consecutive = 0;
    this.lastStart = undefined;
    this.crashTimes = [...this.crashTimes.filter((t) => now - t < Backoff.window), now];
    if (this.crashTimes.length >= Backoff.crashLimit) return 'tripped';
    this.consecutive += 1;
    return { retry: Backoff.delay(this.consecutive) };
  }

  reset(): void {
    this.consecutive = 0;
    this.crashTimes = [];
    this.lastStart = undefined;
  }
}

/** The state after a crash the backoff decided on: the backoff carries `cause`, the trip is `crash_loop` with it as detail
 *  and the time of its next start, Backoff.trippedRetry on. */
export function crashState(decision: BackoffDecision, cause?: Failure): ChildState {
  const detail = cause && `${cause.code}${cause.detail !== undefined ? `: ${cause.detail}` : ''}`;
  return decision === 'tripped'
    ? { kind: 'failed', reason: i18n.t('appCommon:child.crashLoop', { window: Backoff.window, count: Backoff.crashLimit }), code: 'crash_loop',
      ...(detail !== undefined && { detail }), retryAt: Date.now() + Backoff.trippedRetry * 1000 }
    : { kind: 'backoff', seconds: decision.retry, ...cause };
}

/** Seconds until the start that follows `state` from crashState; null for any other state. */
export function restartDelay(state: ChildState): number | null {
  if (state.kind === 'backoff') return state.seconds;
  return state.kind === 'failed' && state.code === 'crash_loop' ? Backoff.trippedRetry : null;
}

export type Health =
  | { kind: 'ready'; degraded: string[]; c6Contract?: string }
  | { kind: 'starting'; stage: string; degraded: string[] }
  | { kind: 'unreachable' };

/** A `GET /health` body: `{"status":"ok"}` is ready, `{"status":"starting","stage":…}` starting, anything else unreachable. */
export function parseHealth(body: unknown): Health {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { kind: 'unreachable' };
  const b = body as Record<string, unknown>;
  const degraded = Array.isArray(b.degraded) && b.degraded.every((x) => typeof x === 'string') ? b.degraded as string[] : [];
  if (b.status === 'ok') return typeof b.c6_contract === 'string' ? { kind: 'ready', degraded, c6Contract: b.c6_contract } : { kind: 'ready', degraded };
  if (b.status === 'starting') return { kind: 'starting', stage: typeof b.stage === 'string' ? b.stage : '', degraded };
  return { kind: 'unreachable' };
}

/** A ready agentd's `c6_contract` against the host manifest's `requires.C6` (`1` there is `v1` in /health); null when they agree. */
export function contractFailure(got: string | undefined, required: string): ChildState | null {
  const want = `v${required}`;
  return got === want ? null
    : { kind: 'failed', reason: i18n.t('appCommon:child.contractMismatch'), detail: `c6_contract ${got ?? 'none'}, host requires ${want}` };
}

type HealthStep =
  | { action: 'ready' }
  | { action: 'wait'; stage?: string }
  | { action: 'kill'; reason: 'no_health_answer' | 'not_ready' };

/** One launch's /health probes: ready ends them; 15 s without an answer or 90 s without ready kills agentd. */
export class HealthWatch {
  private readonly launched: number;
  private answered: number;
  private stage: string | undefined;

  /** `launched` in seconds, on the clock `observe` gets. */
  constructor(launched: number) {
    this.launched = launched;
    this.answered = launched;
  }

  /** `stage` is set when a starting reply names a stage other than the last one. */
  observe(health: Health, now: number): HealthStep {
    if (health.kind === 'ready') return { action: 'ready' };
    let stage: string | undefined;
    if (health.kind === 'starting') {
      this.answered = now;
      if (health.stage !== this.stage) stage = this.stage = health.stage;
    }
    const silent = now - this.answered >= TIMING.healthTimeout;
    if (silent || now - this.launched >= TIMING.readyTimeout) return { action: 'kill', reason: silent ? 'no_health_answer' : 'not_ready' };
    return stage === undefined ? { action: 'wait' } : { action: 'wait', stage };
  }
}

/** Why agentd does not start at all with this config, before the port check; null when it may. */
export function preflightFailure(config: Config): ChildState | null {
  const id = firstMissingFrom(config.missingComponents);
  if (id !== undefined) return { kind: 'failed', reason: i18n.t('appCommon:child.missingComponent', { id }) };
  // Without --character-catalog agentd reads the development sources, which a packaged app lacks.
  if (config.characterLibraryMissing.length > 0) {
    return { kind: 'failed', reason: i18n.t('appCommon:child.noLibrary', { ids: config.characterLibraryMissing.join(' ') }) };
  }
  return null;
}

export interface LaunchContext {
  /** Before the launcher: platform/index.ts `pythonFlags`. */
  pythonFlags?: string[];
  launcherScript: string;
  parentPid: number;
  /** Empty: agentd runs without a character (an empty library). */
  character: string;
  privacyConfigPath?: string;
  /** `--settings-defaulted`: config.json holds the defaults this launch put in place of an unreadable one, so none of its
   *  switches is the user's and agentd deletes nothing at startup. */
  settingsDefaulted?: boolean;
  platform: ShellPlatform;
  /** The shell's user id, for controlEndpoint. */
  uid: number;
  /** `--component-index` when config.json sets none: a packaged build's release index; absent passes none. */
  componentIndex?: string;
  /** `--ui-language`: the display language, which her replies follow while 回复语言 is auto; absent passes none. */
  uiLanguage?: UiLanguage;
}

/** The credential reference path of voice service `id`, shared with agentd (C10). */
export const serviceTokenFile = (supportDir: string, id: 'tts' | 'tts_api' | 'tts_openai' | 'tts_breeze') => `${supportDir}/${id}-token`;

/** sockaddr_un's 104 bytes less the NUL; the helper's ControlListen.maxPathBytes. */
export const MAX_SOCKET_PATH = 103;

/** FNV-1a 64 of the UTF-8 bytes, as 16 hex digits. */
export function fnv1a64(s: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(s)) hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return hash.toString(16).padStart(16, '0');
}

/**
 * The shell's local endpoint `name` for this support dir. macOS: `<supportDir>/run/<name>.sock`, or
 * `/tmp/agentic-complex-<uid>-<hash>/<name>.sock` when that is longer than MAX_SOCKET_PATH. Windows (`uid` unused):
 * the named pipe `\\.\pipe\agentic-complex-<hash>-<name>`, the support dir hashed in lower case.
 */
export function runEndpoint(supportDir: string, name: string, platform: ShellPlatform, uid: number): string {
  if (platform === 'windows') return `\\\\.\\pipe\\agentic-complex-${fnv1a64(supportDir.toLowerCase())}-${name}`;
  const original = `${supportDir}/run/${name}.sock`;
  if (new TextEncoder().encode(original).length <= MAX_SOCKET_PATH) return original;
  return `/tmp/agentic-complex-${uid}-${fnv1a64(supportDir.replace(/\/+$/, ''))}/${name}.sock`;
}

/** `control.listen`'s endpoint, the same for the helper and agentd: runEndpoint's `computer-control`. */
export function controlEndpoint(supportDir: string, platform: ShellPlatform, uid: number): string {
  return runEndpoint(supportDir, 'computer-control', platform, uid);
}

/** `[<python flags>] <launcher> --agentd-dir … --parent-pid … -- <agentd arguments>` (C9 「启动」). */
export function agentdArguments(config: Config, ctx: LaunchContext): string[] {
  // agentd_launcher.py already watches ctx.parentPid; disable daemon/main.py's duplicate watch_parent on os.getppid().
  const args = [...ctx.pythonFlags ?? [], ctx.launcherScript, '--agentd-dir', launchAgentdDir(config), '--parent-pid', String(ctx.parentPid), '--',
    '--no-exit-with-parent',
    '--port', String(config.agentdPort), '--state-dir', config.agentdStateDir,
    '--bin-dir', `${config.supportDir}${ctx.platform === 'windows' ? '\\' : '/'}bin`];
  if (ctx.character !== '' || (config.characterCatalog !== null && config.characters.length > 0)) args.push('--character', ctx.character);
  if (config.characterCatalog !== null) args.push('--character-catalog', config.characterCatalog);
  for (const id of Object.keys(config.harnessSites).sort()) args.push('--harness-site', `${id}=${config.harnessSites[id]}`);
  if (config.gsvServer !== '' && config.gsvSidecarScript !== '') {
    args.push('--gsv-server', config.gsvServer, '--gsv-sidecar-python', config.python, '--gsv-sidecar-script', config.gsvSidecarScript);
  }
  if (config.breezeServer !== '') args.push('--breeze-server', config.breezeServer);
  args.push('--voice-provider', config.voiceProvider, '--gsv-variant', config.gsvVariant);
  args.push('--component-store', componentStoreDir(config.agentdStateDir, ctx.platform));
  const index = config.componentsIndex ?? ctx.componentIndex;
  if (index !== undefined) args.push('--component-index', index);
  if (ctx.privacyConfigPath !== undefined) args.push('--privacy-config', ctx.privacyConfigPath);
  if (ctx.settingsDefaulted === true) args.push('--settings-defaulted');
  if (ctx.uiLanguage !== undefined) args.push('--ui-language', ctx.uiLanguage);
  for (const id of PLUGIN_IDS) args.push(config.plugins[id] ? '--plugin-on' : '--plugin-off', id);
  if (config.plugins.screen_reading || config.plugins.computer_use) {
    args.push('--computer-control-socket', controlEndpoint(config.supportDir, ctx.platform, ctx.uid));
  }
  for (const id of SERVICE_IDS) {
    const s = config.services[id];
    if (s.mode === 'off' || !serviceInUse(id, config.voiceProvider)) continue;
    if (s.mode === 'app') {
      args.push('--mocap-app');
      continue;
    }
    args.push(`--${id}-url`, s.url);
    if (s.mode === 'ssh') args.push(`--${id}-ssh-host`, s.ssh_host);
    if (s.mode === 'ssh' && s.start_script !== '') args.push(`--${id}-ensure-host`, s.ssh_host, `--${id}-ensure-script`, s.start_script);
  }
  // Pass the reference path even before a credential is configured (C10).
  for (const id of ['tts', 'tts_api', 'tts_openai', 'tts_breeze'] as const) args.push(`--${id}-token-file`, serviceTokenFile(config.supportDir, id));
  return args;
}

const PROXY_VARS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'];

const PROXY_SCHEMES: Record<string, string> = { PROXY: 'http', HTTPS: 'https', SOCKS: 'socks5', SOCKS5: 'socks5' };

/** Electron `session.resolveProxy`'s answer (`PROXY h:p; DIRECT`) as the URL of its first entry; '' for DIRECT, none or an
 *  entry of another kind. */
export function systemProxyUrl(resolved: string): string {
  const [kind = '', hostPort = ''] = (resolved.split(';')[0] ?? '').trim().split(/\s+/);
  const scheme = PROXY_SCHEMES[kind.toUpperCase()];
  return scheme === undefined || hostPort === '' ? '' : `${scheme}://${hostPort}`;
}

/** agentd's environment: `base`, or with `proxy` (systemProxyUrl's) that as HTTP_PROXY and HTTPS_PROXY in place of the inherited
 *  proxy variables of any case. NO_PROXY keeps its hosts and adds loopback and the hosts of the services that are on, which
 *  agentd reaches directly. Caps OpenBLAS/OMP thread pools unless already set so high-core hosts do not reserve excess commit. */
export function agentdEnv(config: Config, base: Record<string, string | undefined>, proxy: string): Record<string, string | undefined> {
  const caps = {
    OPENBLAS_NUM_THREADS: base.OPENBLAS_NUM_THREADS ?? '1',
    OMP_NUM_THREADS: base.OMP_NUM_THREADS ?? '2',
  };
  if (proxy === '') return { ...base, ...caps };
  const kept = Object.entries(base).filter(([k]) => k.toUpperCase() === 'NO_PROXY').flatMap(([, v]) => (v ?? '').split(','));
  const services = SERVICE_IDS.map((id) => config.services[id]).filter((s) => s.mode !== 'off').map((s) => URL.parse(s.url)?.hostname.replace(/^\[|\]$/g, '') ?? '');
  const direct = [...kept.map((h) => h.trim()), 'localhost', '127.0.0.1', '::1', ...services].filter((h) => h !== '');
  const env = Object.fromEntries(Object.entries(base).filter(([k]) => !PROXY_VARS.includes(k.toUpperCase())));
  return { ...env, ...caps, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: [...new Set(direct)].join(',') };
}

/** A first launch's 语音 by the machine: while config.json never held it, asks agentd whether her voice would be slow here
 *  (`GET /capabilities?voice_speed=1`, which lists the GPUs once) and saves `firstVoice`'s value, read against config.json
 *  as it is after the answer. What it saved, or null: nothing to ask, no answer or still unknown. */
export async function firstVoiceLaunch(o: { agentd: AgentdApi; read: () => Record<string, unknown>;
  save: (values: Record<string, SettingValue>) => void }): Promise<boolean | null> {
  if (!voiceUnset(o.read())) return null;
  const reply = await o.agentd.json('GET', '/capabilities?voice_speed=1');
  const values = reply.status === 200 ? firstVoice(o.read(), reply.body?.voice_slow) : {};
  const on = values['plugins.voice'];
  if (typeof on !== 'boolean') return null;
  o.save(values);
  return on;
}

/** The failure text the menu shows when the executable cannot be spawned; `code` is the errno name. */
export function launchFailure(code: string | undefined, executable: string): string {
  if (code === 'ENOENT') return i18n.t('appCommon:child.notFound', { path: executable });
  if (code === 'EACCES') return i18n.t('appCommon:child.noPermission', { path: executable });
  return i18n.t('appCommon:child.cannotRun', { path: executable });
}
