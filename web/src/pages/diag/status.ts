import type { FailureComponent } from '../../../../protocol/errors/errors.generated.ts';
import type { AgentdConnection, SupervisorTarget, UsagePartId } from '../../bridge/protocol';
import type { RuntimeProcess, RuntimeSnapshot } from '../../bridge/runtimeSnapshot';
import type { VisualStateKey } from '../../domain';
import { failureEntry, type Failure } from '../../domain/errorText';
import { processState } from '../../domain/processState';
import { runtimeError } from '../../domain/runtimeError';
import { VOICE_REASON_PREFIX } from '../../domain/voiceState';
import type { Load } from '../../features/usage/load';
import { labelTable } from '../../features/labelTable';
import i18next from '../../i18n';
import type { NavTarget } from '../../shell/nav';
import type { CapabilitiesResponse } from '../../bridge/agentd-routes.generated';
import { SERVICE_IDS } from '../../../../protocol/ui-bridge/shell.mts';
import type { ProcKey } from './coverage';

type Kind = RuntimeProcess['state'];

const KIND_TONE: Record<Kind, VisualStateKey> = {
  running: 'running',
  starting: 'waiting',
  stopped: 'stopped',
  backoff: 'warning',
  port_in_use: 'failed',
  failed: 'failed',
};

export interface DiagProcess {
  key: ProcKey;
  tone: VisualStateKey;
  /** The state alone (重启中, 启动失败). */
  state_text: string;
  /** Why it is restarting or failed, as the shell reports it; absent when it reports none. */
  cause?: Failure;
  /** The shell's sentence on a failure that has no code. */
  reason: string | null;
  pid: number | null;
  /** Share of the whole machine in percent, its children's with it; null when not read. */
  cpu_percent: number | null;
  cores: number;
  memory_mb: number | null;
  backoff_s?: number;
}

/** The failure table's part for a process; a service's cause names none. */
export const PART_OF: Readonly<Partial<Record<string, FailureComponent>>> = { agentd: 'agentd', avatar: 'renderer', helper: 'helper' };

/** The shell's cause of a restart or failure (protocol/errors/README.md): `code` and `detail` beside the state, or a code as `reason`. */
function causeOf({ state, code, detail, reason }: RuntimeProcess): Failure | undefined {
  if (state !== 'backoff' && state !== 'failed') return undefined;
  const named = code ?? (failureEntry(reason) ? reason : null);
  return named ? { code: named, ...(detail ? { detail } : {}) } : undefined;
}

const NO_CAUSE = { backoff: null, reason: null, code: null, detail: null };

/** The processes the shell runs, agentd also from the bridge connection, then those only `load` names: the shell's own and the
 *  voice engine's; CPU and memory from `load`. */
export function processesOf(rt: Pick<RuntimeSnapshot, 'processes' | 'services'>, load: Load | null | undefined, connection: AgentdConnection | null): DiagProcess[] {
  const row = (key: ProcKey, s: RuntimeProcess): DiagProcess => {
    const own = load?.members.filter((m) => m.id === key && m.rootPid === s.pid) ?? [];
    const cpu = own.flatMap((m) => m.cpuPercent ?? []);
    const cause = causeOf(s);
    let [tone, text] = [KIND_TONE[s.state], processState(s.state)[1]];
    if (key === 'agentd' && connection != null && connection !== 'connected' && s.state === 'running')
      [tone, text] = ['failed', connection === 'unauthorized' ? i18next.t('diag:process.refused') : i18next.t('common:status.notResponding')];
    return {
      key,
      tone,
      state_text: text,
      ...(cause ? { cause } : {}),
      reason: cause ? null : s.reason,
      pid: s.pid,
      cores: load?.cores ?? 1,
      cpu_percent: cpu.length ? cpu.reduce((a, b) => a + b, 0) : null,
      memory_mb: own.length ? own.reduce((sum, m) => sum + m.memoryBytes, 0) / 2 ** 20 : null,
      ...(s.backoff != null ? { backoff_s: s.backoff } : {}),
    };
  };
  const services = SERVICE_IDS.flatMap((k) => {
    const { state, pid, detail } = rt.services[k];
    return state ? [row(k, { ...NO_CAUSE, state: state.kind, pid, backoff: state.seconds ?? null, reason: state.kind === 'running' ? null : (state.reason ?? detail) })] : [];
  });
  const read = (['shell', 'voice', 'voiceText'] as const).flatMap((k) => {
    const pid = load?.members.find((m) => m.id === k)?.rootPid;
    return pid ? [row(k, { ...NO_CAUSE, state: 'running', pid })] : [];
  });
  const { agentd, avatar, helper } = rt.processes;
  return [row('agentd', agentd), row('avatar', avatar), ...(helper ? [row('helper', helper)] : []), ...services, ...read];
}

export const procName = (k: SupervisorTarget): string => (k === 'agentd' ? i18next.t('diag:shared.agentd') : i18next.t('diag:overview.avatar.name'));

const SERVICE_LIMIT = { cpu: [20, 50], mem: [64, 128] } as { cpu: [number, number]; mem: [number, number] };
/** Attention and too-high lines per process: CPU as a share of one core in percent, memory in MB. */
export const LIMITS: Readonly<Record<UsagePartId, typeof SERVICE_LIMIT>> = {
  shell: { cpu: [80, 200], mem: [1024, 2048] },
  agentd: { cpu: [50, 100], mem: [600, 1024] },
  avatar: { cpu: [120, 250], mem: [1536, 3072] },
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

/** /capabilities items that land on the AI 引擎 row; `voice` lands on 语音's. */
export const KERNEL_CAPS: ReadonlySet<string> = new Set(['generation', 'mouth', 'personal_agent']);

const CAP_LABEL: Readonly<Record<string, string>> = labelTable(['generation', 'mouth', 'voice', 'personal_agent'] as const, (id) => i18next.t(`diag:cap.name.${id}`));
const CAP_ORDER = ['generation', 'mouth', 'voice'];

/** The voice's and the services' own reasons (capabilities.py); an engine's are domain/runtimeError.ts's. */
const CAP_REASON: Readonly<Record<string, string>> = labelTable(
  [
    'settings_unreadable', 'no_tts', 'unreachable', 'bad_stream', 'empty_stream', 'not_running', 'exited', 'timeout', 'plugin_off', 'not_configured',
    'start_failed', 'breeze_model_absent', 'http_401', 'http_503', 'connection_lost', 'engine_broke', 'engine_not_ready',
  ] as const,
  (id) => (id === 'not_running' ? i18next.t('common:status.notRunning') : i18next.t(`diag:cap.reason.${id}`)),
);

/** A capability reason code in words; 其他原因 for a code nothing names. */
export const capReason = (code: string): string => {
  const prefix = VOICE_REASON_PREFIX.find(([p]) => code.startsWith(p))?.[1];
  return CAP_REASON[code] ?? runtimeError(code)?.label ?? (prefix ? i18next.t(`diag:cap.reasonPrefix.${prefix}`) : i18next.t('diag:cap.other'));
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
export function issuesOf(caps: CapabilitiesResponse | null): DiagIssue[] {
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
