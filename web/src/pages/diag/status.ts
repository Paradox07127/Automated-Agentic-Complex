// Diag view model: supervisor state, /diag/state blocks and /capabilities → process rows, link health and issues.
import type { FailureComponent } from '../../../../protocol/errors/errors.generated.ts';
import type { AgentdConnection, ProcessState, SupervisorTarget } from '../../bridge/protocol';
import type { Health, VisualStateKey, WireRuntimePublic } from '../../domain';
import { composeHealth } from '../../domain/adapt';
import { failureEntry, failureWords, type Failure } from '../../domain/errorText';
import { labelTable } from '../../features/labelTable';
import i18next from '../../i18n';
import type { NavTarget } from '../overview/nav';
import type { WireDiagState } from '../../domain/wire';
import type { WireCapabilities } from './wire';
import type { ServiceId } from '../../../../protocol/ui-bridge/shell.mts';

/** The processes supervisor.state reports: a service only under `ssh` or `local`, `voice` (gsv_server) and `voiceText`
 *  (its text sidecar) only while agentd runs them; supervisor.restart takes none of them. */
export type ProcKey = SupervisorTarget | ServiceId | 'voice' | 'voiceText';
type Supervised = Partial<Record<ProcKey, ProcessState>>;

/** The services' rows, in order; each has a name and what the shell's process is for. */
export const SERVICE_ROWS: readonly ServiceId[] = ['tts', 'tts_api', 'tts_openai', 'tts_breeze', 'motion', 'mocap', 'llm'];

/** agentd's local voice engine's rows: id and program. */
const VOICE_ROWS: readonly ['voice' | 'voiceText', string][] = [
  ['voice', 'gsv_server'],
  ['voiceText', 'text_sidecar.py'],
];

/** One supervised child. */
export interface Child {
  kind: 'running' | 'starting' | 'stopped' | 'backoff' | 'portInUse' | 'external' | 'failed' | 'unknown';
  /** Backoff seconds, for `backoff`. */
  backoff_s?: number;
  /** Failure text, for `failed`. */
  reason?: string;
}

export function parseChild(state: string | undefined): Child {
  if (state == null) return { kind: 'unknown' };
  const backoff = /^backoff\((\d+)\)$/.exec(state);
  if (backoff) return { kind: 'backoff', backoff_s: Number(backoff[1]) };
  const failed = /^failed\((.*)\)$/.exec(state);
  if (failed) return { kind: 'failed', reason: failed[1] ?? '' };
  return ['running', 'starting', 'stopped', 'portInUse', 'external'].includes(state) ? { kind: state as Child['kind'] } : { kind: 'unknown' };
}

const CHILD_TONE: Record<Child['kind'], VisualStateKey> = {
  running: 'running',
  starting: 'waiting',
  stopped: 'stopped',
  backoff: 'warning',
  portInUse: 'failed',
  external: 'running',
  failed: 'failed',
  unknown: 'idle',
};

const childText = (kind: Child['kind']): string =>
  kind === 'running' || kind === 'stopped' || kind === 'unknown' ? i18next.t(`common:status.${kind}`) : i18next.t(`diag:process.child.${kind}`);

export interface DiagProcess {
  key: ProcKey;
  name: string;
  sub: string;
  tone: VisualStateKey;
  /** The state, and the cause's reason after it when there is one. */
  status_text: string;
  /** The state alone (重启中, 启动失败), for a row that shows `cause` beside it. */
  state_text: string;
  /** Why it is restarting or failed, as the shell reports it; absent when it reports none. */
  cause?: Failure;
  healthy: boolean;
  pid: number | null;
  /** Share of one core in percent, from supervisor.state; null when not read. */
  cpu_percent: number | null;
  cores?: number;
  memory_mb: number | null;
  backoff_s?: number;
  /** supervisor.restart accepts it. */
  restartable: boolean;
}

/** The failure table's part for a row's process; a service's cause names none. */
export const PART_OF: Readonly<Partial<Record<ProcKey, FailureComponent>>> = { agentd: 'agentd', avatar: 'renderer' };

/** The shell's cause of a restart or failure (protocol/errors/README.md): `code` and `detail` beside the state, or a code as
 *  the `failed(…)` reason. */
function causeOf(s: ProcessState | undefined, c: Child): Failure | undefined {
  if (c.kind !== 'backoff' && c.kind !== 'failed') return undefined;
  if (s?.code) return { code: s.code, ...(s.detail ? { detail: s.detail } : {}) };
  return c.kind === 'failed' && failureEntry(c.reason) ? { code: c.reason!, ...(s?.detail ? { detail: s.detail } : {}) } : undefined;
}

/** 后台服务, 角色, the `ssh` and `local` services and the voice engine's processes from supervisor.state; agentd also from the
 *  bridge connection. */
export function processesOf(sup: Supervised | null, connection: AgentdConnection | null, cores = 1): DiagProcess[] {
  const row = (key: ProcKey, name: string, sub: string): DiagProcess => {
    const c = parseChild(sup?.[key]?.state);
    const cause = causeOf(sup?.[key], c);
    let [tone, text] = [CHILD_TONE[c.kind], childText(c.kind)];
    const state = text;
    if (cause) text = i18next.t('diag:process.withReason', { state: text, reason: failureWords(cause, PART_OF[key]).reason });
    else if (c.kind === 'failed' && c.reason) text = i18next.t('diag:process.withReason', { state: text, reason: c.reason });
    if (key === 'agentd' && connection != null && connection !== 'connected' && c.kind === 'running')
      [tone, text] = ['failed', connection === 'unauthorized' ? i18next.t('diag:process.refused') : i18next.t('common:status.notResponding')];
    return {
      key,
      name,
      sub,
      tone,
      status_text: text,
      state_text: cause ? state : text,
      ...(cause ? { cause } : {}),
      healthy: tone === 'running',
      pid: sup?.[key]?.pid ?? null,
      cores,
      cpu_percent: sup?.[key]?.cpuPercent ?? null,
      memory_mb: sup?.[key]?.memoryMB ?? null,
      ...(c.kind === 'backoff' && sup?.[key]?.backoff != null ? { backoff_s: sup[key].backoff } : {}),
      restartable: key === 'agentd' || key === 'avatar',
    };
  };
  const services = SERVICE_ROWS.filter((k) => sup?.[k]).map((k) => row(k, i18next.t(`diag:process.service.${k}.name`), i18next.t(`diag:process.service.${k}.sub`)));
  const voice = VOICE_ROWS.filter(([k]) => sup?.[k]).map(([k, sub]) => row(k, i18next.t(`diag:process.voice.${k}`), sub));
  return [row('agentd', procName('agentd'), 'agentd'), row('avatar', procName('avatar'), i18next.t('diag:shared.renderHost')), ...services, ...voice];
}

/** A restartable process's name. */
export const procName = (k: SupervisorTarget): string => (k === 'agentd' ? i18next.t('diag:shared.agentd') : i18next.t('common:nav.operator'));

/** Attention and too-high lines per process: CPU as a share of one core in percent, memory in MB. */
export const LIMITS: Readonly<Record<ProcKey, { cpu: [number, number]; mem: [number, number] }>> = {
  agentd: { cpu: [50, 100], mem: [600, 1024] },
  avatar: { cpu: [120, 250], mem: [1536, 3072] },
  tts: { cpu: [20, 50], mem: [64, 128] },
  tts_api: { cpu: [20, 50], mem: [64, 128] },
  tts_openai: { cpu: [20, 50], mem: [64, 128] },
  tts_breeze: { cpu: [20, 50], mem: [64, 128] },
  motion: { cpu: [20, 50], mem: [64, 128] },
  mocap: { cpu: [20, 50], mem: [64, 128] },
  llm: { cpu: [20, 50], mem: [64, 128] },
  voice: { cpu: [150, 400], mem: [1536, 3072] },
  voiceText: { cpu: [50, 100], mem: [384, 768] },
};

/** Past the attention line → warn, past the too-high line → bad. */
export const levelOf = (v: number | null, [warn, bad]: [number, number]): 'warn' | 'bad' | null => (v == null ? null : v >= bad ? 'bad' : v >= warn ? 'warn' : null);

/** The lamp of a process row: a running one is green, the rest keep their state. */
export const lampOf = (p: DiagProcess): VisualStateKey => (p.tone === 'running' ? 'ok' : p.tone);

/** Link health; the avatar node carries the supervisor's backoff seconds. */
export function healthOf(
  connection: AgentdConnection,
  runtime: WireRuntimePublic | null,
  sup: Partial<Record<SupervisorTarget, ProcessState>> | null,
  d: WireDiagState | null,
  fps: number | null,
): Health {
  const h = composeHealth(connection, runtime, sup, d, fps);
  const c = parseChild(sup?.avatar?.state);
  return c.kind === 'backoff' ? { ...h, avatar: { child: { backoff: sup?.avatar?.backoff ?? 0 }, fps: null } } : h;
}

export interface DiagIssue {
  id: string;
  title: string;
  detail: string;
  /** agentd's reason code, for the tooltip. */
  code?: string;
  to: NavTarget | null;
}

const CAP_LABEL: Readonly<Record<string, string>> = labelTable(['generation', 'mouth', 'voice', 'personal_agent'] as const, (id) => i18next.t(`diag:cap.name.${id}`));
const CAP_ORDER = ['generation', 'mouth', 'voice'];

/** Capability reason codes from agentd (capabilities.py, trace_format.py); personal_agent and generation also carry the
 *  runtime status error (character_agent/integration.py). */
export const CAP_REASON: Readonly<Record<string, string>> = labelTable(
  [
    'missing_api_key', 'sign_in_required', 'plan_usage_not_enabled', 'secret_store_unavailable', 'credential_permissions', 'settings_unreadable',
    'no_tts', 'no_llm', 'unreachable', 'bad_stream', 'empty_stream', 'not_running', 'runtime_missing', 'local_runtime_missing',
    'bundled_runtime_missing', 'runtime_discovery_pending', 'runtime_probe_pending', 'local_node_missing', 'runtime_version_not_verified',
    'runtime_protocol_unavailable', 'sdk_protocol_unavailable', 'sdk_policy_capability_missing', 'sdk_effort_capability_missing',
    'codex_model_catalog_unavailable', 'native_login_required', 'pi_connection_missing', 'acp_agent_missing', 'acp_auth_required',
    'product_login_required', 'product_login_checking', 'pi_provider_model_required', 'character_context_unavailable', 'unsupported_openai_endpoint',
    'missing_provider_api_key', 'local_no_auth_requires_compatible', 'unauthenticated_provider_requires_loopback',
    'native_login_requires_native_provider', 'exited', 'timeout', 'plugin_off', 'not_configured', 'start_failed',
    'breeze_model_absent', 'llm_service_off',
  ] as const,
  (id) => (id === 'not_running' ? i18next.t('common:status.notRunning') : i18next.t(`diag:cap.reason.${id}`)),
);

/** Voice reasons with a variable tail, by prefix; the more specific first. */
const CAP_REASON_PREFIX = [
  ['not_configured:', 'notConfigured'],
  ['unsupported:', 'unsupported'],
  ['ensure:', 'ensure'],
  ['probe:base_not_ready', 'baseNotReady'],
  ['probe:engine_failed', 'engineFailed'],
  ['probe:', 'probe'],
  ['engine_failed', 'engineFailed'],
  ['base_absent', 'baseAbsent'],
  ['base_downloading', 'baseDownloading'],
  ['base_failed', 'baseFailed'],
] as const;

/** A capability reason code in words; 其他原因 for a code this page does not know. */
const capReason = (code: string): string => {
  const prefix = CAP_REASON_PREFIX.find(([p]) => code.startsWith(p))?.[1];
  return CAP_REASON[code] ?? (prefix ? i18next.t(`diag:cap.reasonPrefix.${prefix}`) : i18next.t('diag:cap.other'));
};

const CAP_FIX: Readonly<Record<string, NavTarget>> = {
  generation: { page: 'settings', group: 'kernel', item: 'kernel' },
  personal_agent: { page: 'settings', group: 'kernel', item: 'kernel' },
  mouth: { page: 'settings', group: 'kernel', item: 'kernel' },
  voice: { page: 'settings', group: 'perm', item: 'tts' },
};
/** Reasons fixed on another row than their capability's. */
const REASON_FIX: Readonly<Record<string, NavTarget>> = {
  native_login_required: { page: 'settings', group: 'kernel', item: 'kernelLogin' },
  product_login_required: { page: 'settings', group: 'kernel', item: 'kernelLogin' },
  llm_service_off: { page: 'settings', group: 'kernel', item: 'svc_llm' },
};

/** Degraded or unavailable /capabilities items; sharing the user turned off and a muted voice are not problems. */
export function issuesOf(caps: WireCapabilities | null): DiagIssue[] {
  if (!caps) return [];
  const rank = (k: string) => (CAP_ORDER.includes(k) ? CAP_ORDER.indexOf(k) : CAP_ORDER.length);
  return Object.entries(caps.items)
    .filter(([name, it]) => (it.state === 'degraded' || it.state === 'unavailable') && !(name.startsWith('share_') && it.reason === 'off') && !(name === 'voice' && it.reason === 'muted'))
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([name, it]) => ({
      id: name,
      title: i18next.t(it.state === 'unavailable' ? 'diag:cap.unavailable' : 'diag:cap.limited', { name: CAP_LABEL[name] ?? name }),
      detail: it.reason ? capReason(it.reason) : i18next.t('diag:cap.noReason'),
      ...(it.reason ? { code: it.reason } : {}),
      to: (it.reason ? REASON_FIX[it.reason] : undefined) ?? CAP_FIX[name] ?? null,
    }));
}
