import type { FailureComponent } from '../../../../protocol/errors/errors.generated.ts';
import type { AgentdConnection, SupervisorTarget, UsagePartId } from '../../bridge/protocol';
import type { RuntimeProcess, RuntimeSnapshot } from '../../bridge/runtimeSnapshot';
import type { VisualStateKey } from '../../domain';
import { failureEntry, failureWords, type Failure } from '../../domain/errorText';
import { VOICE_REASON_PREFIX } from '../../domain/voiceState';
import type { Load } from '../../features/usage/load';
import { labelTable } from '../../features/labelTable';
import i18next from '../../i18n';
import type { NavTarget } from '../../shell/nav';
import type { WireCapabilities } from './wire';
import type { ServiceId } from '../../../../protocol/ui-bridge/shell.mts';

/** The processes with a row: a service only under `ssh` or `local`, `voice` (gsv_server) and `voiceText` (its text sidecar)
 *  only while agentd runs them; supervisor.restart takes none of them. */
export type ProcKey = Exclude<UsagePartId, 'shell'>;

/** The services' rows, in order; each has a name and what the shell's process is for. */
export const SERVICE_ROWS: readonly ServiceId[] = ['tts', 'tts_api', 'tts_openai', 'tts_breeze', 'motion', 'mocap', 'llm'];

/** agentd's local voice engine's rows: id and program. */
const VOICE_ROWS: readonly ['voice' | 'voiceText', string][] = [
  ['voice', 'gsv_server'],
  ['voiceText', 'text_sidecar.py'],
];

type Kind = RuntimeProcess['state'];

const KIND_TONE: Record<Kind, VisualStateKey> = {
  running: 'running',
  starting: 'waiting',
  stopped: 'stopped',
  backoff: 'warning',
  port_in_use: 'failed',
  external: 'running',
  failed: 'failed',
};

const kindText = (kind: Kind): string =>
  kind === 'running' || kind === 'stopped' ? i18next.t(`common:status.${kind}`) : i18next.t(`diag:process.child.${kind === 'port_in_use' ? 'portInUse' : kind}`);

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
  pid: number | null;
  /** Share of the whole machine in percent, its children's with it; null when not read. */
  cpu_percent: number | null;
  cores: number;
  memory_mb: number | null;
  backoff_s?: number;
  restartable: boolean;
}

/** The failure table's part for a row's process; a service's cause names none. */
export const PART_OF: Readonly<Partial<Record<ProcKey, FailureComponent>>> = { agentd: 'agentd', avatar: 'renderer' };

/** The shell's cause of a restart or failure (protocol/errors/README.md): `code` and `detail` beside the state, or a code as `reason`. */
function causeOf({ state, code, detail, reason }: RuntimeProcess): Failure | undefined {
  if (state !== 'backoff' && state !== 'failed') return undefined;
  const named = code ?? (failureEntry(reason) ? reason : null);
  return named ? { code: named, ...(detail ? { detail } : {}) } : undefined;
}

const NO_CAUSE = { backoff: null, reason: null, code: null, detail: null };

/** 后台服务, 角色 and the `ssh` and `local` services as the shell runs them, agentd also from the bridge connection, and the voice
 *  engine's processes `load` names; CPU and memory from `load`. */
export function processesOf(rt: Pick<RuntimeSnapshot, 'processes' | 'services'>, load: Load | null | undefined, connection: AgentdConnection | null): DiagProcess[] {
  const row = (key: ProcKey, name: string, sub: string, s: RuntimeProcess): DiagProcess => {
    const own = load?.members.filter((m) => m.id === key && m.rootPid === s.pid) ?? [];
    const cpu = own.flatMap((m) => m.cpuPercent ?? []);
    const cause = causeOf(s);
    let [tone, text] = [KIND_TONE[s.state], kindText(s.state)];
    const state = text;
    if (cause) text = i18next.t('diag:process.withReason', { state: text, reason: failureWords(cause, PART_OF[key]).reason });
    else if (s.reason) text = i18next.t('diag:process.withReason', { state: text, reason: s.reason });
    if (key === 'agentd' && connection != null && connection !== 'connected' && s.state === 'running')
      [tone, text] = ['failed', connection === 'unauthorized' ? i18next.t('diag:process.refused') : i18next.t('common:status.notResponding')];
    return {
      key,
      name,
      sub,
      tone,
      status_text: text,
      state_text: cause ? state : text,
      ...(cause ? { cause } : {}),
      pid: s.pid,
      cores: load?.cores ?? 1,
      cpu_percent: cpu.length ? cpu.reduce((a, b) => a + b, 0) : null,
      memory_mb: own.length ? own.reduce((sum, m) => sum + m.memoryBytes, 0) / 2 ** 20 : null,
      ...(s.backoff != null ? { backoff_s: s.backoff } : {}),
      restartable: key === 'agentd' || key === 'avatar',
    };
  };
  const services = SERVICE_ROWS.flatMap((k) => {
    const { state, pid, detail } = rt.services[k];
    return state ? [row(k, i18next.t(`diag:process.service.${k}.name`), i18next.t(`diag:process.service.${k}.sub`), { ...NO_CAUSE, state: state.kind, pid, backoff: state.seconds ?? null, reason: state.reason ?? null, detail })] : [];
  });
  const voice = VOICE_ROWS.flatMap(([k, sub]) => {
    const pid = load?.members.find((m) => m.id === k)?.rootPid;
    return pid ? [row(k, i18next.t(`diag:process.voice.${k}`), sub, { ...NO_CAUSE, state: 'running', pid })] : [];
  });
  return [row('agentd', procName('agentd'), 'agentd', rt.processes.agentd), row('avatar', procName('avatar'), i18next.t('diag:shared.renderHost'), rt.processes.avatar), ...services, ...voice];
}

export const procName = (k: SupervisorTarget): string => (k === 'agentd' ? i18next.t('diag:shared.agentd') : i18next.t('common:nav.operator'));

const SERVICE_LIMIT = { cpu: [20, 50], mem: [64, 128] } as { cpu: [number, number]; mem: [number, number] };
/** Attention and too-high lines per process: CPU as a share of one core in percent, memory in MB. */
export const LIMITS: Readonly<Record<ProcKey, typeof SERVICE_LIMIT>> = {
  agentd: { cpu: [50, 100], mem: [600, 1024] },
  avatar: { cpu: [120, 250], mem: [1536, 3072] },
  tts: SERVICE_LIMIT,
  tts_api: SERVICE_LIMIT,
  tts_openai: SERVICE_LIMIT,
  tts_breeze: SERVICE_LIMIT,
  motion: SERVICE_LIMIT,
  mocap: SERVICE_LIMIT,
  llm: SERVICE_LIMIT,
  voice: { cpu: [150, 400], mem: [1536, 3072] },
  voiceText: { cpu: [50, 100], mem: [384, 768] },
};

export const levelOf = (v: number | null, [warn, bad]: [number, number]): 'warn' | 'bad' | null => (v == null ? null : v >= bad ? 'bad' : v >= warn ? 'warn' : null);

export const lampOf = (p: DiagProcess): VisualStateKey => (p.tone === 'running' ? 'ok' : p.tone);

export interface DiagIssue {
  id: string;
  title: string;
  detail: string;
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
    'bundled_runtime_missing', 'runtime_discovery_pending', 'runtime_probe_pending', 'local_node_missing',
    'runtime_protocol_unavailable', 'codex_model_catalog_unavailable', 'native_login_required', 'pi_connection_missing', 'acp_agent_missing', 'acp_auth_required',
    'product_login_required', 'product_login_checking', 'pi_provider_model_required', 'character_context_unavailable',
    'missing_provider_api_key', 'local_no_auth_requires_compatible', 'unauthenticated_provider_requires_loopback',
    'native_login_requires_native_provider', 'exited', 'timeout', 'plugin_off', 'not_configured', 'start_failed',
    'breeze_model_absent', 'llm_service_off', 'http_401', 'http_503', 'connection_lost',
  ] as const,
  (id) => (id === 'not_running' ? i18next.t('common:status.notRunning') : i18next.t(`diag:cap.reason.${id}`)),
);

/** A capability reason code in words; 其他原因 for a code this page does not know. */
const capReason = (code: string): string => {
  const prefix = VOICE_REASON_PREFIX.find(([p]) => code.startsWith(p))?.[1];
  return CAP_REASON[code] ?? (prefix ? i18next.t(`diag:cap.reasonPrefix.${prefix}`) : i18next.t('diag:cap.other'));
};

const CAP_FIX: Readonly<Record<string, NavTarget>> = {
  generation: { page: 'settings', group: 'kernel', item: 'kernel' },
  personal_agent: { page: 'settings', group: 'kernel', item: 'kernel' },
  mouth: { page: 'settings', group: 'kernel', item: 'kernel' },
  voice: { page: 'features', item: 'tts' },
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
      to: (it.reason ? REASON_FIX[it.reason] : undefined) ?? CAP_FIX[name] ?? null,
    }));
}
