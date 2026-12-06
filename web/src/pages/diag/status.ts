// Diag view model: supervisor state, /diag/state blocks and /capabilities → process rows, link health and issues.
import type { FailureComponent } from '../../../../protocol/errors/errors.generated.ts';
import type { AgentdConnection, ProcessState, ServiceId, SupervisorTarget } from '../../bridge/protocol';
import type { Health, VisualStateKey, WireRuntimePublic } from '../../domain';
import { composeHealth } from '../../domain/adapt';
import { failureEntry, failureWords, type Failure } from '../../domain/errorText';
import type { NavTarget } from '../overview/nav';
import type { WireDiagState } from '../../domain/wire';
import type { WireCapabilities } from './wire';

/** supervisor.state reports a service only under `ssh` or `local`, `voice` (gsv_server) and `voiceText` (its text sidecar)
 *  only while agentd runs them; supervisor.restart takes none of them. */
export type ProcessKey = 'agentd' | 'avatar' | 'voice' | 'voiceText' | ServiceId;
/** The processes supervisor.state reports. */
export type ProcKey = SupervisorTarget | ServiceId | 'voice' | 'voiceText';
type Supervised = Partial<Record<ProcKey, ProcessState>>;

/** The services' rows: name and what the shell's process is for. */
export const SERVICE_ROWS: readonly [ServiceId, string, string][] = [
  ['tts', '口型同步接口', '连接口型同步接口'],
  ['tts_api', 'GPT-SoVITS 接口', '连接 GPT-SoVITS 接口'],
  ['tts_openai', 'OpenAI 兼容接口', '连接 OpenAI 兼容接口'],
  ['motion', '动作服务', '连接动作生成服务'],
  ['mocap', '动捕服务', '连接视频动捕服务'],
  ['llm', '模型服务', '连接兼容模型服务'],
];

/** agentd's local voice engine's rows: name and program. */
const VOICE_ROWS: readonly ['voice' | 'voiceText', string, string][] = [
  ['voice', 'GPT-SoVITS 引擎', 'gsv_server'],
  ['voiceText', '语音文本前端', 'text_sidecar.py'],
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

const CHILD_TEXT: Record<Child['kind'], [VisualStateKey, string]> = {
  running: ['running', '运行中'],
  starting: ['waiting', '启动中'],
  stopped: ['stopped', '已停止'],
  backoff: ['warning', '重启中'],
  portInUse: ['failed', '端口被占用'],
  external: ['running', '外部进程'],
  failed: ['failed', '启动失败'],
  unknown: ['idle', '未知'],
};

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
export function processesOf(sup: Supervised | null, connection: AgentdConnection | null): DiagProcess[] {
  const row = (key: ProcKey, name: string, sub: string): DiagProcess => {
    const c = parseChild(sup?.[key]?.state);
    const cause = causeOf(sup?.[key], c);
    let [tone, text] = CHILD_TEXT[c.kind];
    const state = text;
    if (cause) text = `${text}：${failureWords(cause, PART_OF[key]).reason}`;
    else if (c.kind === 'failed' && c.reason) text = `${text}：${c.reason}`;
    if (key === 'agentd' && connection != null && connection !== 'connected' && c.kind === 'running') [tone, text] = ['failed', connection === 'unauthorized' ? '拒绝连接' : '无响应'];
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
      cpu_percent: sup?.[key]?.cpuPercent ?? null,
      memory_mb: sup?.[key]?.memoryMB ?? null,
      ...(c.kind === 'backoff' && sup?.[key]?.backoff != null ? { backoff_s: sup[key].backoff } : {}),
      restartable: key === 'agentd' || key === 'avatar',
    };
  };
  const services = SERVICE_ROWS.filter(([k]) => sup?.[k]).map(([k, name, sub]) => row(k, name, sub));
  const voice = VOICE_ROWS.filter(([k]) => sup?.[k]).map(([k, name, sub]) => row(k, name, sub));
  return [row('agentd', '后台服务', 'agentd'), row('avatar', '角色', '渲染宿主'), ...services, ...voice];
}

/** Attention and too-high lines per process: CPU as a share of one core in percent, memory in MB. */
export const LIMITS: Readonly<Record<ProcKey, { cpu: [number, number]; mem: [number, number] }>> = {
  agentd: { cpu: [50, 100], mem: [600, 1024] },
  avatar: { cpu: [120, 250], mem: [1536, 3072] },
  tts: { cpu: [20, 50], mem: [64, 128] },
  tts_api: { cpu: [20, 50], mem: [64, 128] },
  tts_openai: { cpu: [20, 50], mem: [64, 128] },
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

const CAP_LABEL: Readonly<Record<string, string>> = {
  generation: '对白模型',
  mouth: '对话',
  voice: '语音',
  personal_agent: '角色运行',
};
const CAP_ORDER = ['generation', 'mouth', 'voice'];

/** Capability reason codes from agentd (capabilities.py, trace_format.py). */
export const CAP_REASON: Readonly<Record<string, string>> = {
  missing_api_key: '未配置 API 密钥',
  sign_in_required: '未登录 ChatGPT',
  plan_usage_not_enabled: '未授权订阅额度',
  secret_store_unavailable: '系统凭据存储无法访问',
  credential_permissions: '凭据文件权限须为 600',
  settings_unreadable: '无法读取配置文件',
  no_tts: '未配置语音合成，当前仅展示文字',
  no_llm: '角色运行环境未就绪',
  tts_unavailable: 'TTS 服务不可用',
  unreachable: '无法连接 TTS 服务',
  bad_stream: 'TTS 返回的音频流损坏',
  empty_stream: 'TTS 未返回音频',
  not_running: '未运行',
  // personal_agent / generation: the runtime status error (character_agent/integration.py).
  runtime_missing: '执行内核未安装',
  local_runtime_missing: '未找到本地执行内核程序',
  bundled_runtime_missing: '应用内置内核不完整',
  runtime_discovery_pending: '正在检测执行内核',
  runtime_probe_pending: '正在检查执行内核程序',
  local_node_missing: '未找到本地 Node.js',
  runtime_version_not_verified: '内核兼容性检查未通过',
  runtime_protocol_unavailable: '角色入口不可用',
  sdk_protocol_unavailable: '内核缺少必要接口',
  sdk_policy_capability_missing: '内核缺少必要的权限控制能力',
  sdk_effort_capability_missing: '内核缺少所需的推理设置能力',
  codex_model_catalog_unavailable: '无法读取内核模型目录',
  native_login_required: '尚未登录内核',
  pi_connection_missing: 'Pi 无可用模型连接',
  acp_agent_missing: '未选择 ACP 智能体',
  acp_auth_required: 'ACP 智能体尚未登录',
  product_login_required: '尚未在应用内登录内核',
  product_login_checking: '正在检查登录状态',
  pi_provider_model_required: '未填写服务提供方和模型',
  character_context_unavailable: '角色资料未就绪',
  unsupported_openai_endpoint: '不支持此接口地址',
  missing_provider_api_key: '未配置 API 密钥',
  local_no_auth_requires_compatible: '免密钥连接仅限本地兼容服务',
  unauthenticated_provider_requires_loopback: '免密钥连接仅限本地回环地址',
  native_login_requires_native_provider: '本地登录须配合本地工具服务使用',
  exited: '本地模型进程已退出',
  timeout: '响应超时',
  plugin_off: '所属功能已关闭',
  not_configured: '未配置语音合成服务',
  start_failed: '语音模块启动出错',
};

/** Voice reasons with a variable tail, by prefix; the more specific first. */
const CAP_REASON_PREFIX: ReadonlyArray<[string, string]> = [
  ['not_configured:', '语音合成服务未配置完整'],
  ['unsupported:', '当前角色不支持语音'],
  ['ensure:', '语音服务没能启动'],
  ['probe:base_not_ready', '语音底模未就绪'],
  ['probe:engine_failed', '语音引擎出错'],
  ['probe:', '语音服务检测未通过'],
  ['engine_failed', '语音引擎出错'],
  ['base_absent', '语音底模未下载'],
  ['base_downloading', '语音底模下载中'],
  ['base_failed', '语音底模下载失败'],
];

/** A capability reason code in words; 其他原因 for a code this page does not know. */
export const capReason = (code: string): string =>
  CAP_REASON[code] ?? CAP_REASON_PREFIX.find(([prefix]) => code.startsWith(prefix))?.[1] ?? '其他原因';

const CAP_FIX: Readonly<Record<string, NavTarget>> = {
  generation: { page: 'settings', group: 'kernel', item: 'kernel' },
  personal_agent: { page: 'settings', group: 'kernel', item: 'kernel' },
  mouth: { page: 'settings', group: 'kernel', item: 'kernel' },
  voice: { page: 'settings', group: 'speak', item: 'tts' },
};
/** Reasons fixed on another row than their capability's. */
const REASON_FIX: Readonly<Record<string, NavTarget>> = {
  native_login_required: { page: 'settings', group: 'kernel', item: 'kernelLogin' },
  product_login_required: { page: 'settings', group: 'kernel', item: 'kernelLogin' },
  llm_service_off: { page: 'settings', group: 'services', item: 'svc_llm' },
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
      title: `${CAP_LABEL[name] ?? name}${it.state === 'unavailable' ? '不可用' : '受限'}`,
      detail: it.reason ? capReason(it.reason) : '后台服务未返回原因',
      ...(it.reason ? { code: it.reason } : {}),
      to: (it.reason ? REASON_FIX[it.reason] : undefined) ?? CAP_FIX[name] ?? null,
    }));
}
