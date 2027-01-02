// agentd's supervision:
// the states, the restart backoff, the health deadlines and the C9 command line. Processes and timers are src/main's.
import errors from '../../../../protocol/errors/errors.json' with { type: 'json' };
import type { FailureTable } from '../../../../protocol/errors/errors.generated.ts';
import type { Failure } from './c3.ts';
import type { AgentdApi } from './c6.ts';
import { componentStoreDir, type Config, isVoice } from './config.ts';
import { i18n } from './i18n.ts';
import { utf8Bytes } from './json.ts';
import { firstVoice, type SettingValue, voiceUnset } from './settings.ts';
import type { UiLanguage } from '../../../../protocol/i18n/language.mts';
import { SERVICE_IDS, type ShellPlatform } from '../../../../protocol/ui-bridge/shell.mts';

/** `code` and `detail` (protocol/errors/README.md) say why it crashed or failed, where known. */
export type ChildState =
  | { kind: 'stopped' } | { kind: 'starting' } | { kind: 'running' } | { kind: 'portInUse' }
  | { kind: 'backoff'; seconds: number; code?: string; detail?: string }
  | { kind: 'failed'; reason: string; code?: string; detail?: string };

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

/** Seconds. */
export const TIMING = {
  /** agentd is killed after this long without any /health answer while it starts. */
  healthTimeout: 15,
  /** agentd is killed when it is not ready this long after launch, even while it answers starting. */
  readyTimeout: 90,
  /** Between checks of an agentd port held by another process. */
  portRecheck: 30,
  /** Between /health probes while agentd starts: `running` follows ready by half of it on average. */
  probeInterval: 0.05,
  /** Between /health probes once agentd was ready, and how long each of them waits for its answer. */
  watchInterval: 10,
  /** agentd is ended after this long awake without a /health answer once it was ready. The answer takes no lock and reads no
   *  file, so store work, an import or a model load does not hold it up; a machine short of memory can, for many seconds. */
  watchTimeout: 60,
  /** Between looks at the system's proxy while agentd runs; no event tells of a change. */
  proxyCheck: 30,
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

/** The state after a crash the backoff decided on: the backoff carries `cause`, the trip is `crash_loop` with it as detail. */
export function crashState(decision: BackoffDecision, cause?: Failure): ChildState {
  const detail = cause && `${cause.code}${cause.detail !== undefined ? `: ${cause.detail}` : ''}`;
  return decision === 'tripped'
    ? { kind: 'failed', reason: i18n.t('appCommon:child.crashLoop', { window: Backoff.window, count: Backoff.crashLimit }), code: 'crash_loop',
      ...(detail !== undefined && { detail }) }
    : { kind: 'backoff', seconds: decision.retry, ...cause };
}

/** The renderer's state after it exits: 78 (the package does not load), 69 (no usable Metal device) and 71 (Vulkan cannot run)
 * fail without a restart. `cause` is the failure it gave; without its code the exit status's generic one stands. */
export function rendererExit(status: number | null, signal: string | null, backoff: Backoff, cause: Partial<Failure> = {}): ChildState {
  const as = (generic: string): Failure => ({ code: cause.code ?? generic, ...(cause.detail !== undefined && { detail: cause.detail }) });
  if (signal === null && status === 78) return failedState(as('load_failed'), 'load_failed');
  if (signal === null && (status === 69 || status === 71)) return failedState(as('gpu_unavailable'), 'gpu_unavailable');
  return crashState(backoff.recordCrash(), as('host_exit'));
}

/** Seconds until the start that follows `state` from crashState; null for any other state. */
export function restartDelay(state: ChildState): number | null {
  if (state.kind === 'backoff') return state.seconds;
  return state.kind === 'failed' && state.code === 'crash_loop' ? Backoff.trippedRetry : null;
}

export type Health =
  | { kind: 'ready' }
  | { kind: 'starting'; stage: string }
  | { kind: 'unreachable' };

/** A `GET /health` body: `{"status":"ok"}` is ready, `{"status":"starting","stage":…}` starting, anything else unreachable. */
export function parseHealth(body: unknown): Health {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { kind: 'unreachable' };
  const b = body as Record<string, unknown>;
  if (b.status === 'ok') return { kind: 'ready' };
  if (b.status === 'starting') return { kind: 'starting', stage: typeof b.stage === 'string' ? b.stage : '' };
  return { kind: 'unreachable' };
}

type HealthStep =
  | { action: 'ready' }
  | { action: 'wait'; stage?: string }
  | { action: 'kill'; reason: 'no_health_answer' | 'not_ready' };

/** One launch's /health probes: 15 s without an answer or 90 s without ready kills agentd while it starts, and once it was
 *  ready 60 s without an answer. */
export class HealthWatch {
  private answered = 0;
  private stage: string | undefined;
  ready = false;

  /** `now` in seconds awake since the launch; `slept`: the machine or the shell stood still since the last probe. `ready` comes
   *  once; `stage` is set when a starting reply names a stage other than the last one. */
  observe(health: Health, now: number, slept = false): HealthStep {
    if (this.ready) {
      if (health.kind === 'ready' || slept) this.answered = now;
      return now - this.answered >= TIMING.watchTimeout ? { action: 'kill', reason: 'no_health_answer' } : { action: 'wait' };
    }
    if (health.kind === 'ready') {
      this.ready = true;
      this.answered = now;
      return { action: 'ready' };
    }
    let stage: string | undefined;
    if (health.kind === 'starting') {
      this.answered = now;
      if (health.stage !== this.stage) stage = this.stage = health.stage;
    }
    const silent = now - this.answered >= TIMING.healthTimeout;
    if (silent || now >= TIMING.readyTimeout) return { action: 'kill', reason: silent ? 'no_health_answer' : 'not_ready' };
    return stage === undefined ? { action: 'wait' } : { action: 'wait', stage };
  }
}

export interface LaunchContext {
  /** Before the script: platform/index.ts `pythonFlags`. */
  pythonFlags?: string[];
  /** Run in place of `server.py` in config.json's `agentd_dir`: a test's. */
  serverScript?: string;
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
  /** `--shared-stickers`: directory of shared official stickers; absent passes none. */
  sharedStickers?: string;
}

/** The credential reference path of voice service `id`, shared with agentd (C10). */
export const serviceTokenFile = (supportDir: string, id: 'tts_api' | 'tts_openai' | 'tts_breeze') => `${supportDir}/${id}-token`;

/** sockaddr_un's 104 bytes less the NUL. */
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
  if (utf8Bytes(original) <= MAX_SOCKET_PATH) return original;
  return `/tmp/agentic-complex-${uid}-${fnv1a64(supportDir.replace(/\/+$/, ''))}/${name}.sock`;
}

/** `control.listen`'s endpoint, the same for the helper and agentd. */
export function controlEndpoint(supportDir: string, platform: ShellPlatform, uid: number): string {
  return runEndpoint(supportDir, 'computer-control', platform, uid);
}

/** `[<python flags>] <agentd dir>/server.py --parent-pid … <agentd arguments>` (C9 「启动」). The services, the plug-ins and the voice's
 *  engine agentd reads in config.json itself. */
export function agentdArguments(config: Config, ctx: LaunchContext): string[] {
  const args = [...ctx.pythonFlags ?? [], ctx.serverScript ?? `${config.agentdDir}${ctx.platform === 'windows' ? '\\' : '/'}server.py`,
    '--parent-pid', String(ctx.parentPid), '--port', String(config.agentdPort), '--state-dir', config.agentdStateDir];
  if (ctx.character !== '' || (config.characterCatalog !== null && config.characters.length > 0)) args.push('--character', ctx.character);
  if (config.characterCatalog !== null) args.push('--character-catalog', config.characterCatalog);
  if (ctx.sharedStickers !== undefined) args.push('--shared-stickers', ctx.sharedStickers);
  for (const id of Object.keys(config.harnessSites).sort()) args.push('--harness-site', `${id}=${config.harnessSites[id]}`);
  if (config.gsvServer !== '' && config.gsvSidecarScript !== '') {
    args.push('--gsv-server', config.gsvServer, '--gsv-sidecar-python', config.python, '--gsv-sidecar-script', config.gsvSidecarScript);
  }
  if (config.breezeServer !== '') args.push('--breeze-server', config.breezeServer);
  args.push('--component-store', componentStoreDir(config.agentdStateDir, ctx.platform));
  const index = config.componentsIndex ?? ctx.componentIndex;
  if (index !== undefined) args.push('--component-index', index);
  if (ctx.privacyConfigPath !== undefined) args.push('--privacy-config', ctx.privacyConfigPath);
  if (ctx.settingsDefaulted === true) args.push('--settings-defaulted');
  if (ctx.uiLanguage !== undefined) args.push('--ui-language', ctx.uiLanguage);
  args.push('--computer-control-socket', controlEndpoint(config.supportDir, ctx.platform, ctx.uid));
  // Pass the reference path even before a credential is configured (C10).
  for (const id of ['tts_api', 'tts_openai', 'tts_breeze'] as const) args.push(`--${id}-token-file`, serviceTokenFile(config.supportDir, id));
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
 *  proxy variables of any case; a SOCKS one, which Claude Code cannot use there, as ALL_PROXY alone. NO_PROXY keeps its hosts and
 *  adds loopback and the hosts of the services that are on, which agentd reaches directly; a voice service's stays out, as
 *  agentd's voice requests go by no proxy variable. Caps OpenBLAS/OMP thread pools unless
 *  already set so high-core hosts do not reserve excess commit; AGENTD_ADDED_ENV names the caps, which agentd keeps from the engines. */
export function agentdEnv(config: Config, base: Record<string, string | undefined>, proxy: string): Record<string, string | undefined> {
  const added = Object.entries({ OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '2' }).filter(([k]) => base[k] === undefined);
  const caps = { ...Object.fromEntries(added), AGENTD_ADDED_ENV: added.map(([k]) => k).join(',') };
  if (proxy === '') return { ...base, ...caps };
  const kept = Object.entries(base).filter(([k]) => k.toUpperCase() === 'NO_PROXY').flatMap(([, v]) => (v ?? '').split(','));
  const services = SERVICE_IDS.filter((id) => !isVoice(id) && !['off', 'app'].includes(config.services[id].mode))
    .map((id) => URL.parse(config.services[id].url)?.hostname.replace(/^\[|\]$/g, '') ?? '');
  const direct = [...kept.map((h) => h.trim()), 'localhost', '127.0.0.1', '::1', ...services].filter((h) => h !== '');
  const set = proxy.startsWith('socks5:') ? { ALL_PROXY: proxy } : { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: undefined };
  const env = Object.fromEntries(Object.entries(base).filter(([k]) => k.toUpperCase() !== 'NO_PROXY' && !(k.toUpperCase() in set)));
  return { ...env, ...caps, ...set, NO_PROXY: [...new Set(direct)].join(',') };
}

/** The proxy variables of `env`, as `PUT /network/proxies` takes them. */
export const proxyVariables = (env: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined && PROXY_VARS.includes(e[0].toUpperCase())));

/** A first launch's 语音 by the machine: while config.json never held it, asks agentd whether her voice would be slow here
 *  (`GET /capabilities?voice_speed=1`, which lists the GPUs once), saves `firstVoice`'s values, read against config.json as it
 *  is after the answer, and has agentd mute her. Whether her voice stays on, or null: nothing to ask, no answer or still
 *  unknown. */
export async function firstVoiceLaunch(o: { agentd: AgentdApi; read: () => Record<string, unknown>;
  save: (values: Record<string, SettingValue>) => void }): Promise<boolean | null> {
  if (!voiceUnset(o.read())) return null;
  const reply = await o.agentd.json('GET', '/capabilities?voice_speed=1');
  const values = reply.status === 200 ? firstVoice(o.read(), reply.body?.voice_slow) : {};
  if (Object.keys(values).length === 0) return null;
  o.save(values);
  if (values.mute !== true) return true;
  await o.agentd.json('POST', '/settings/changed', { ui_language: i18n.language });
  return false;
}

/** The failure text the menu shows when the executable cannot be spawned; `code` is the errno name. */
export function launchFailure(code: string | undefined, executable: string): string {
  if (code === 'ENOENT') return i18n.t('appCommon:child.notFound', { path: executable });
  if (code === 'EACCES') return i18n.t('appCommon:child.noPermission', { path: executable });
  return i18n.t('appCommon:child.cannotRun', { path: executable });
}
