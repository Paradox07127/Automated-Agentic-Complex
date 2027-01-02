import { AgentdCallError, agentdDetail, del, get, post, put, seg } from '../../bridge/agentd';
import { DAILIES_KEY } from '../../data/accessReset';
import { bridgeFailure, explain } from '../../domain/errorText';
import { getBridge } from '../../bridge';
import type { PickedHandle } from '../../bridge/protocol';
import type {
  AgentScopeRevokedResponse, AgentScopesResponse, AttentionDeleteResponse, BlacklistAddResponse, BlacklistDefaultsResponse, BlacklistRemoveResponse,
  ChatgptLogoutResponse, DailiesResponse, DailiesRunsResponse, HooksDisconnectResponse, LiveKeyResponse, LiveModelsResponse, LiveStateResponse, LiveTestResponse, MocapHealthResponse, MocapSettingsResponse,
  MotionSettingsResponse, ObservationBriefsSettingsResponse, ProactiveSettingsResponse, ProactiveStatsResponse,
  SettingsResetResponse,
} from '../../bridge/agentd-routes.generated';
import type { BlacklistField, WireBlacklist, WireKernelModels, WireProductLogin, WireRuntimePublic, WireRuntimeSettings } from '../../domain/wire';
import type {
  WireCatalog,
  WireChatgpt,
  WireModelSettings,
  WireModelTest,
  WireScope,
} from './wire';
import { labelTable } from '../../features/labelTable';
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
export const liveModels = () => get<LiveModelsResponse>('/live/models');
export const liveKey = () => get<LiveKeyResponse>('/live/key');
export const saveLiveKey = (body: { api_key: string } | { clear_key: true }) => post<LiveKeyResponse>('/live/key', body);
export const testLiveConnection = () => post<LiveTestResponse>('/live/test');
export const liveState = () => get<LiveStateResponse>('/live/state');

/** The one cache entry for `GET /model/settings`. */
export const MODELS_QUERY = queryOptions({ queryKey: ['settings', 'models'], queryFn: () => get<WireModelSettings>('/model/settings') });
export const saveModels = (body: Record<string, unknown>) => post<WireModelSettings>('/model/settings', body);
export const testModels = () => post<WireModelTest>('/model/test', {});

/** `ranges` is empty until the motion service has answered. */
export type MotionSource = MotionSettingsResponse;
/** POST /motion/test: health, skeleton and one short clip retargeted for the current character; total_ms is its generate and retarget. */
export const testMotion = (body: { token?: string }) =>
  post<{ ok: boolean; total_ms?: number; model?: string; device?: string; reason?: string }>('/motion/test', body);
export const readMotion = () => get<MotionSource>('/motion/settings');
/** A token `''` removes the saved one. */
export const saveMotion = (body: { token: string }) => put<MotionSource>('/motion/settings', body);

export type MocapSource = MocapSettingsResponse;
export const readMocap = () => get<MocapSource>('/mocap/settings');
export const saveMocap = (body: Partial<Omit<MocapSource, 'token_set' | 'token_elsewhere'>> & { token?: string }) => put<MocapSource>('/mocap/settings', body);
export const testMocap = () => get<MocapHealthResponse>('/mocap/health');
export const DAILIES_QUERY = queryOptions({ queryKey: DAILIES_KEY, queryFn: () => get<DailiesResponse>('/dailies') });
/** The runs under way; unlike `GET /dailies`, it starts no program. */
export const readDailyRuns = () => get<DailiesRunsResponse>('/dailies/run');
type Arknights = DailiesResponse['arknights'];
/** Picks the game, with any of its settings; `program` null: the one agentd finds. */
export type DailiesChange = { tell_progress?: boolean } & (
  | { game: 'endfield'; folder?: PickedHandle; config?: string }
  | { game: 'arknights'; program?: PickedHandle | null } & Partial<Pick<Arknights, 'config' | 'tasks' | 'stage' | 'server' | 'connection' | 'address'>>);
export const saveDailies = (body: DailiesChange) => put<DailiesResponse>('/dailies', body);
export const runDailies = (game: DailiesResponse['game'], action: 'start' | 'stop') => post<DailiesResponse>('/dailies/run', { game, action });
/** `refresh` asks the service as well, for the models Pi's catalog lacks. */
export const readCatalog = (refresh = false) => post<WireCatalog>('/model/catalog', refresh ? { refresh } : {});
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

/** engine.py acp_agents(): the agents on this computer, and a picked one that is gone (`found` false). */
export interface AcpAgent {
  id: string;
  name: string;
  version: string | null;
  found: boolean;
  /** Null until a refresh. */
  probe: { ok: boolean; auth_methods: Array<{ id?: string; name?: string; _meta?: Record<string, unknown> }> | null; error: string | null } | null;
  /** Its own tools can be kept off, which agentd asks of every purpose but chat and computer. */
  lockable: boolean;
}
/** `refresh` runs initialize on each of them (about 10 s). */
export const readAcpAgents = (refresh = false) => get<{ agents: AcpAgent[] }>(refresh ? '/character/acp/agents?refresh=1' : '/character/acp/agents').then((r) => r.agents);

export type ProactiveStats = ProactiveStatsResponse;
/** 免打扰 turns on by itself in quiet_ranges, only while quiet_enabled. */
export type ProactiveSettings = ProactiveSettingsResponse;
/** A quiet range: [start, end) in local minutes of the day 0-1439, start != end; start > end crosses midnight. */
export type QuietRange = ProactiveSettings['quiet_ranges'][number];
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
export const removeBlacklist = (field: keyof WireBlacklist, value: string) => del<BlacklistRemoveResponse>('/blacklist', { field, value });
export const restoreBlacklist = () => post<BlacklistDefaultsResponse>('/blacklist/defaults', {});

export type Range = '15m' | '1h' | 'today';
export const forgetRecent = (range: Range) => del<Record<string, number>>(`/observation?range=${range}`);
export const clearAttention = () => del<AttentionDeleteResponse>('/attention');

export const disconnectHooks = (target: 'claude') => post<HooksDisconnectResponse>('/integrations/hooks/disconnect', { target });

/** Codex, Claude Code and DeepSeek Harness as this machine has them; agentd runs their CLIs for seconds. */
export const readLocalKernels = () => get<{ kernels: LocalKernel[] }>('/character/local-kernels');

/** The one cache entry for `GET /agent/scopes`. */
export const SCOPES_QUERY = { queryKey: ['settings', 'scopes'], queryFn: async () => (await get<AgentScopesResponse>('/agent/scopes')).scopes };
export async function addFolder(say: (message: string, opts?: Pick<ToastOptions, 'severity'>) => void, current: () => boolean): Promise<WireScope | null> {
  const pick = async (purpose: 'scope_root' | 'scope_output', none: string) => {
    try {
      const h = await getBridge().files.pickFolder({ purpose });
      if (!h && current()) say(none);
      return h;
    } catch (e) {
      if (current()) say(i18next.t('settings:scope.pickFailed', { reason: bridgeReason(e) }), { severity: 'danger' });
      return null;
    }
  };
  const root = await pick('scope_root', i18next.t('settings:scope.noFolder'));
  if (!root || !current()) return null;
  const out = await pick('scope_output', i18next.t('settings:scope.noOutput'));
  if (!out || !current()) return null;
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

/** A rejected bridge op's reason in words. */
export const bridgeReason = (e: unknown): string => explain(e).text;

/** Runs a shell action and resolves true; a shell without it says `unsupported`, a failed one `failed` with the reason. */
export const appAction = (notify: SettingsModel['notify'], name: AppActionName, unsupported: string, failed: (reason: string) => string): Promise<boolean> =>
  getBridge().app.action(name).then(
    () => true,
    (e: unknown) => {
      notify(bridgeFailure(e).code === 'not_implemented' ? { message: unsupported, severity: 'warning' } : { message: failed(bridgeReason(e)), severity: 'danger' });
      return false;
    },
  );

const OWN = labelTable(['runtime_missing', 'plugin_off', 'runtime_discovery_pending', 'invalid_token'] as const, (id) =>
  id === 'invalid_token' ? i18next.t('settingsGroups:shared.testFail.badToken') : i18next.t(`settings:runtimeError.${id}`));

/** The reason for a failed call, then the cause as the service reported it; `unknown`: the reason for a code nothing here names. */
export function failure(e: unknown, unknown: string = i18next.t('settings:api.refused')): { text: string; reason: string } {
  const { text, code } = explain(e, OWN);
  if (!(e instanceof AgentdCallError)) return { text, reason: text };
  const reason = code ? unknown : text;
  const detail = agentdDetail(e);
  return { text: detail ? `${reason}\n${detail}` : reason, reason };
}

/** Why POST /voice/test itself was refused. */
export const voiceTestError = (e: unknown): string => (e instanceof AgentdCallError && e.code === 'no_tts' ? i18next.t('settingsGroups:voiceTest.ttsOff') : failure(e).text);
