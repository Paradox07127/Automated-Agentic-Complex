import { AgentdCallError, del, get, isConflict, post, put, seg } from '../../bridge/agentd';
import { bridgeFailure, codeText, conflictText, serverFaultText } from '../../domain/errorText';
import { getBridge } from '../../bridge';
import type {
  AgentScopeRevokedResponse, AgentScopesResponse, AttentionDeleteResponse, BlacklistAddResponse, BlacklistDefaultsResponse, BlacklistRemoveResponse,
  CharacterAcpInstallResponse, ChatgptLogoutResponse, HooksDisconnectResponse, LiveKeyResponse, LiveStateResponse, LiveTestResponse, MocapSettingsResponse,
  MotionSettingsResponse, ObservationBriefsSettingsResponse, ProactiveStatsResponse,
  SettingsResetResponse,
} from '../../bridge/agentd-routes.generated';
import type { AllowField, BlacklistField, WireBlacklist, WireKernelModels, WireProductLogin, WireRuntimePublic, WireRuntimeSettings } from '../../domain/wire';
import type {
  WireCatalog,
  WireChatgpt,
  WireModelSettings,
  WireModelTest,
  WireScope,
} from './wire';
import { runtimeError } from '../../domain/runtimeError';
import i18next from '../../i18n';
import type { ToastOptions } from '../../shell/toast';
import type { SettingsModel } from './model';
import type { AppActionName } from '../../../../protocol/ui-bridge/shell.mts';
import { queryOptions, useQuery } from '@tanstack/react-query';


export interface LocalKernel {
  backend: 'codex' | 'claude' | 'acp';
  acp_agent: string | null;
  name: string;
  version: string | null;
  /** unsupported: installed, but its version cannot be driven; signed_out: the app signs it in. */
  state: 'ready' | 'signed_out' | 'unsupported' | 'missing';
}

/** PUT /character/runtime preserves omitted settings (bodies.runtimeSettings). */
export const saveRuntime = (body: Partial<WireRuntimeSettings>) => put<WireRuntimePublic>('/character/runtime', body);

export type LiveScope = 'display' | 'window';
export type LiveState = { phase?: string; scope?: LiveScope; fps?: number; video?: boolean; on: boolean; receiving: boolean; ended: string | null; capture_error?: string };
export const liveKey = () => get<LiveKeyResponse>('/live/key');
export const saveLiveKey = (body: { api_key: string } | { clear_key: true }) => post<LiveKeyResponse>('/live/key', body);
export const testLiveConnection = () => post<LiveTestResponse>('/live/test');
export const liveState = () => get<LiveStateResponse>('/live/state');

/** The one cache entry for `GET /model/settings`. */
export const MODELS_QUERY = queryOptions({ queryKey: ['settings', 'models'], queryFn: () => get<WireModelSettings>('/model/settings') });
export const saveModels = (body: Record<string, unknown>) => post<WireModelSettings>('/model/settings', body);
export const testModels = () => post<WireModelTest>('/model/test', {});

export type MotionParameter = 'steps' | 'text_weight' | 'path_weight';
/** `ambient`: she makes up new motions while idle (generated backend only). A parameter left out is at the service's default; `ranges` is empty until the motion service has answered. */
export type MotionSource = MotionSettingsResponse;
/** POST /motion/test: health, skeleton and one short clip retargeted for the current character; total_ms is its generate and retarget. */
export const testMotion = (body: { token?: string }) =>
  post<{ ok: boolean; total_ms?: number; model?: string; device?: string; reason?: string }>('/motion/test', body);
export const readMotion = () => get<MotionSource>('/motion/settings');
/** A token `''` removes the saved one; no `token` key keeps it. `parameters` replaces all the saved ones. */
export const saveMotion = (body: { backend?: MotionSource['backend']; token?: string; ambient?: boolean; parameters?: MotionSource['parameters'] }) => put<MotionSource>('/motion/settings', body);

export type MocapSource = MocapSettingsResponse;
export interface MocapHealth extends MocapSource {
  ok: boolean;
  configured: boolean;
  service_backend?: string;
  available_backends?: string[];
  device?: string;
  busy?: boolean;
  reason?: string;
}
export const readMocap = () => get<MocapSource>('/mocap/settings');
export const saveMocap = (body: Partial<Omit<MocapSource, 'token_set'>> & { token?: string }) => put<MocapSource>('/mocap/settings', body);
export const testMocap = () => get<MocapHealth>('/mocap/health');
export const readCatalog = () => post<WireCatalog>('/model/catalog', {});
/** The providers of Pi's catalog, whichever service is saved. */
export const readProviders = () => post<WireCatalog>('/model/catalog', { providers: true });
/** config.json's `services`, read through the shell. */
export const useServiceRecords = () => useQuery({ queryKey: ['settings', 'services'], queryFn: () => getBridge().services.read(), refetchOnWindowFocus: false });
/** agentd opens the sign-in page in the browser itself and answers with the account state; a saved account's id signs that one in again, none adds one. */
export const chatgptStart = (profile_id?: string) => post<WireChatgpt>('/model/chatgpt/start', profile_id ? { profile_id } : {});
export const chatgptCancel = () => post<WireChatgpt>('/model/chatgpt/cancel', {});
export const chatgptSelect = (profile_id: string) => post<WireChatgpt>('/model/chatgpt/select', { profile_id });
/** agentd answers only whether the provider revoked the refresh token; the account state comes from a reload. */
export const chatgptLogout = (profile_id: string) => post<ChatgptLogoutResponse>('/model/chatgpt/logout', { profile_id });

/** Sign-in of the saved kernel in the app: agentd or the kernel opens the browser; the state comes back in `/character/runtime`. `method_id` picks an ACP agent's method. */
export const loginStart = (method_id?: string) => post<WireProductLogin>('/character/login/start', method_id ? { method_id } : {});
export const loginCancel = () => post<WireProductLogin>('/character/login/cancel', {});
export const loginLogout = () => post<WireProductLogin>('/character/login/logout', {});

/** The models a kernel runs, with each one's efforts; `refresh` asks the kernel again instead of agentd's last answer. */
export const readKernelModels = (kernel: string, acp_agent: string | null, refresh = false) =>
  get<WireKernelModels>(`/character/models?${new URLSearchParams({ kernel, ...(acp_agent ? { acp_agent } : {}), ...(refresh ? { refresh: '1' } : {}) })}`);

/** integration.py acp_agents(): `probe` is set on local agents after a refresh only. */
export interface AcpAgent {
  id: string;
  name: string;
  version: string | null;
  source: 'local' | 'npx' | 'uvx';
  command: string[];
  probe: { ok: boolean; auth_methods: Array<{ id?: string; name?: string; _meta?: Record<string, unknown> }> | null; error: string | null } | null;
  /** The kernel that runs this harness directly; settings offer it instead of the bridge. */
  native_backend: 'claude' | 'codex' | null;
  /** Its own tools can be kept off, which agentd asks of every purpose but chat and computer. */
  lockable: boolean;
}
export interface AcpAgents {
  agents: AcpAgent[];
  npx: boolean;
  uvx: boolean;
}
/** `refresh` runs initialize on each local agent (about 10 s). */
export const readAcpAgents = (refresh = false) => get<AcpAgents>(refresh ? '/character/acp/agents?refresh=1' : '/character/acp/agents');
/** `exit` is null when the install ran past agentd's time limit. */
export type AcpInstall = CharacterAcpInstallResponse;
/** A global `npm install -g` or `uv tool install` of a registry npx/uvx agent; it lists as local afterwards. */
export const installAcpAgent = (agent_id: string) => post<AcpInstall>('/character/acp/install', { agent_id });

export type ProactiveStats = ProactiveStatsResponse;
/** A quiet range: [start, end) in local minutes of the day 0-1439, start != end; start > end crosses midnight. */
export type QuietRange = [number, number];
/** 免打扰 turns on by itself in quiet_ranges, only while quiet_enabled. */
export interface ProactiveSettings {
  quiet_enabled: boolean;
  quiet_ranges: QuietRange[];
}
export const readProactiveSettings = () => get<ProactiveSettings>('/proactive/settings');
/** Takes any non-empty subset of the settings and answers with all of them. */
export const saveProactiveSettings = (body: Partial<ProactiveSettings>) => put<ProactiveSettings>('/proactive/settings', body);
/** agentd's plain settings that are not at their default, by settings row. */
export const readReset = () => get<SettingsResetResponse>('/settings/reset').then((r) => r.rows);
export const saveReset = () => post<SettingsResetResponse>('/settings/reset');
export const readProactiveStats = (days = 7) => get<ProactiveStats>(`/proactive/stats?days=${days}`);

export type BriefSettings = ObservationBriefsSettingsResponse;
export const readBriefSettings = () => get<BriefSettings>('/observation/briefs/settings');
/** Takes any subset of the settings keys and answers with all of them. */
export const saveBriefSettings = (body: Partial<BriefSettings>) => post<BriefSettings>('/observation/briefs/settings', body);

export const addBlacklist = (field: BlacklistField, value: string, delete_existing: boolean) =>
  post<BlacklistAddResponse>('/blacklist', { field, value, delete_existing });
export const removeBlacklist = (field: BlacklistField, value: string) => del<BlacklistRemoveResponse>('/blacklist', { field, value });
export const restoreBlacklist = () => post<BlacklistDefaultsResponse>('/blacklist/defaults', {});
export const setBlacklistMode = (mode: WireBlacklist['mode']) => post<{ mode: WireBlacklist['mode'] }>('/blacklist/mode', { mode });
export const addAllow = (field: AllowField, value: string) => post<BlacklistAddResponse>('/blacklist', { list: 'allow', field, value });
export const removeAllow = (field: AllowField, value: string) => del<BlacklistRemoveResponse>('/blacklist', { list: 'allow', field, value });

export type Range = '15m' | '1h' | 'today';
export const forgetRecent = (range: Range) => del<Record<string, number>>(`/observation?range=${range}`);
export const clearAttention = () => del<AttentionDeleteResponse>('/attention');

export const disconnectHooks = (target: 'claude') => post<HooksDisconnectResponse>('/integrations/hooks/disconnect', { target });

/** Codex, Claude Code and DeepSeek Harness as this machine has them; agentd runs their CLIs for seconds. */
export const readLocalKernels = () => get<{ kernels: LocalKernel[] }>('/character/local-kernels');

/** The one cache entry for `GET /agent/scopes`. */
export const SCOPES_QUERY = { queryKey: ['settings', 'scopes'], queryFn: async () => (await get<AgentScopesResponse>('/agent/scopes')).scopes };
/** Asks for a folder she may read and one for her output, then grants both; null when that did not happen, said through `say`. */
export async function addFolder(say: (message: string, opts?: Pick<ToastOptions, 'severity'>) => void): Promise<WireScope | null> {
  const pick = async (purpose: 'scope_root' | 'scope_output', none: string) => {
    try {
      const h = await getBridge().files.pickFolder({ purpose });
      if (!h) say(none);
      return h;
    } catch (e) {
      say(i18next.t('settings:scope.pickFailed', { reason: bridgeReason(e) }), { severity: 'danger' });
      return null;
    }
  };
  const root = await pick('scope_root', i18next.t('settings:scope.noFolder'));
  const out = root && (await pick('scope_output', i18next.t('settings:scope.noOutput')));
  if (!out) return null;
  try {
    const scope = await post<WireScope>('/agent/scopes', { roots: [root], output_root: out });
    say(i18next.t('settings:scope.granted', { name: root.displayName }), { severity: 'success' });
    return scope;
  } catch (e) {
    say(i18next.t('settings:lists.failed', { what: i18next.t('settings:scope.grantFailed', { name: root.displayName }), reason: failure(e).text }), { severity: 'danger' });
    return null;
  }
}
export const revokeScope = (id: string) => post<AgentScopeRevokedResponse>(`/agent/scopes/${seg(id)}/revoke`, {});

/** A rejected bridge op's reason in words; its detail is the shell's raw error, so it is not shown. */
export const bridgeReason = (e: unknown): string => codeText(bridgeFailure(e).code) ?? i18next.t('settingsGroups:shared.unknownReason');

/** Runs a shell action and resolves true; a shell without it says `unsupported`, a failed one `failed` with the reason. */
export const appAction = (notify: SettingsModel['notify'], name: AppActionName, unsupported: string, failed: (reason: string) => string): Promise<boolean> =>
  getBridge().app.action(name).then(
    () => true,
    (e: unknown) => {
      notify(bridgeFailure(e).code === 'not_implemented' ? { message: unsupported, severity: 'warning' } : { message: failed(bridgeReason(e)), severity: 'danger' });
      return false;
    },
  );

/** The reason for a failed call, then the cause as the service reported it; `unknown`: the reason for a code nothing here names. */
export function failure(e: unknown, unknown: string = i18next.t('settings:api.refused')): { text: string; reason: string; conflict: boolean } {
  const plain = (reason: string, conflict = false) => ({ text: reason, reason, conflict });
  if (!(e instanceof AgentdCallError)) return plain(i18next.t('settings:api.noNative'));
  if (e.code === 'offline') return plain(i18next.t('settings:api.offline'));
  if (isConflict(e)) return plain(conflictText(), true);
  const reason = serverFaultText(e) ?? runtimeError(e.code)?.label ?? unknown;
  return { text: e.detail ? `${reason}\n${e.detail}` : reason, reason, conflict: false };
}
