// Page ids backed by agentd: which wire key each one is, the option sets of the old settings page, and the request bodies.
import type { PickedHandle, SettingValue } from '../../bridge';
import { runtimeSettings } from '../../domain/bodies';
import { formatTokens } from '../../domain';
import i18next from '../../i18n';
import type { Resources } from '../../../../protocol/i18n/resources';
import type { WireEffortLevel, WireKernelModel, WireRoute, WireRoutePurpose, WireRuntimePublic, WireRuntimeSettings } from '../../domain/wire';
import type { ModelProvider, ThinkingLevel, WireBackendConfig, WireCatalogModel, WireModelSettings, WireModelTest } from './wire';

export type Vals = Record<string, SettingValue>;
export type Opt = { value: string; label: string; disabled?: boolean };
export type Target = 'runtime' | 'models';

/** settings.py ROUTES in table order. */
export type TableRoute = WireRoutePurpose;
export const ROUTES: readonly TableRoute[] = ['chat', 'background', 'judge', 'understand', 'memory', 'computer'];

/** Draft ids of a route row: its kernel ('' follows the main kernel, `acp:<id>` a local ACP agent), model and effort. */
export const routeIds = (p: WireRoutePurpose) => ({ kernel: `route_${p}`, model: `route_${p}_model`, effort: `route_${p}_effort` });

/** PUT /character/runtime keys (settings.py DEFAULTS); every route cell writes `routes`. */
export const RUNTIME_FIELD: Readonly<Record<string, keyof WireRuntimeSettings>> = {
  kernel: 'backend',
  runsrc: 'runtime_source',
  exe: 'executable',
  acct: 'auth_source',
  provider: 'provider',
  mainModel: 'model',
  mainEffort: 'effort',
  ...Object.fromEntries(ROUTES.flatMap((p) => Object.values(routeIds(p)).map((id) => [id, 'routes' as const]))),
  maxCost: 'max_budget_usd',
  scope: 'scope_id',
  k_ask: 'interactive_tools',
  archive: 'history_retention',
  webAccess: 'web_access',
  acpAgent: 'acp_agent',
  acpLauncher: 'acp_launcher',
  workspace: 'workspace_dir',
  replyLang: 'reply_language',
  piApproval: 'pi_tool_approval',
  capUsd: 'daily_budget_usd',
  capTokens: 'daily_token_cap',
  unpricedIn: 'unpriced_usd_per_mtok',
  unpricedOut: 'unpriced_usd_per_mtok',
};

/** The rows of `unpriced_usd_per_mtok`, which is written whole. */
const UNPRICED = { unpricedIn: 'input', unpricedOut: 'output' } as const;

/** POST /model/settings keys of the chosen provider's connection; `svc` is the provider, and its `model` is pi's default. */
const MODEL_FIELD: Readonly<Record<string, keyof WireBackendConfig>> = {
  apiBase: 'base_url',
  chatModel: 'model',
  think: 'reasoning_effort',
  ctxWindow: 'context_window',
  maxOut: 'max_output_tokens',
  images: 'supports_images',
  reasoning: 'reasoning',
  piProvider: 'pi_provider',
};
const MODEL_IDS = new Set(['svc', ...Object.keys(MODEL_FIELD)]);

export function targetOf(id: string): Target | null {
  if (id in RUNTIME_FIELD) return 'runtime';
  if (MODEL_IDS.has(id)) return 'models';
  return null;
}

export const KERNEL_LABEL: Readonly<Record<string, string>> = { codex: 'Codex', pi: 'Pi', acp: 'ACP', claude: 'Claude Code' };

export const RUNSRC: Opt[] = [
  { value: 'bundled', get label() { return i18next.t('settings:fields.runsrc.bundled'); } },
  { value: 'local', get label() { return i18next.t('settings:fields.runsrc.local'); } },
];

/** Pi reads only the credentials Agentic Complex holds, which its existing_login also means. Claude Code takes no API key. */
export function acctOptions(backend: string, current?: unknown): Opt[] {
  if (backend === 'deepseek-harness')
    return [
      { value: 'existing_login', label: i18next.t('settings:fields.acct.deepseekLogin') },
      { value: 'api_key', label: i18next.t('settings:fields.acct.apiKey') },
    ];
  if (backend === 'pi')
    return [
      { value: current === 'existing_login' ? 'existing_login' : 'api_key', label: i18next.t('settings:fields.acct.modelAccount') },
      { value: 'local_no_auth', label: i18next.t('settings:fields.acct.localNoAuth') },
    ];
  return [
    { value: 'existing_login', label: i18next.t('settings:fields.acct.cliLogin') },
    ...(backend === 'claude' ? [] : [{ value: 'api_key', label: i18next.t('settings:fields.acct.apiKey') }]),
    { value: 'product_login', label: i18next.t('settings:fields.acct.productLogin') },
  ];
}

/** providers.py catalog() row of `/character/runtime` `provider_profiles`. */
export interface ProviderProfile {
  id: string;
  title: string;
  auth_source: string;
}

/** Codex and Claude Code take only their own provider or none; Pi takes its connection page's, a built-in one or a catalog profile. */
export function providerOptions(backend: string, profiles: readonly ProviderProfile[] = []): Opt[] {
  if (backend === 'pi') {
    const svc = (v: string) => ({ value: v, label: SVC.find((o) => o.value === v)?.label ?? v });
    return [{ value: '', label: i18next.t('settings:fields.defaultAccount') }, svc('anthropic'), svc('openai'), ...profiles.map((p) => ({ value: p.id, label: p.title })), svc('compatible')];
  }
  const own = backend === 'claude' ? 'anthropic' : 'openai';
  return [
    { value: '', label: i18next.t('settings:fields.inherit') },
    { value: own, label: own },
  ];
}

export const ARCHIVE: Opt[] = (['7d', '30d', 'keep'] as const).map((value) => ({
  value,
  get label() {
    return i18next.t(`settings:fields.archive.${value}`);
  },
}));

export const REPLY_LANGUAGE: Opt[] = [
  { value: 'auto', get label() { return i18next.t('settings:fields.replyLanguage.auto'); } },
  { value: 'zh-Hans', get label() { return i18next.t('settingsItems:options.ui_language.zh-Hans'); } },
  { value: 'en', get label() { return i18next.t('settingsItems:options.ui_language.en'); } },
  { value: 'ja', get label() { return i18next.t('settingsItems:options.ui_language.ja'); } },
  { value: 'harness', get label() { return i18next.t('settings:fields.replyLanguage.harness'); } },
];

/** An effort or thinking level's name. */
const level = (l: keyof Resources['settings']['fields']['level']) => i18next.t(`settings:fields.level.${l}`);

export const RUNTIME_EFFORT: Opt[] = [
  { value: '', get label() { return i18next.t('settings:fields.appDefault'); } },
  { value: 'inherit', get label() { return i18next.t('settings:fields.inherit'); } },
  ...(['low', 'medium', 'high', 'xhigh', 'max'] as const).map((value) => ({
    value,
    get label() {
      return level(value);
    },
  })),
];

/** A kernel's model select: '' named after its default model, then each listed model; a saved id the list lacks stays as itself. */
export function modelOptions(models: readonly WireKernelModel[], saved: string): Opt[] {
  const def = models.find((m) => m.default);
  return [
    { value: '', label: def ? i18next.t('settings:fields.kernelDefaultNamed', { name: def.name || def.id }) : i18next.t('settings:fields.kernelDefault') },
    ...models.map((m) => ({ value: m.id, label: m.name || m.id })),
    ...(saved && !models.some((m) => m.id === saved) ? [{ value: saved, label: saved }] : []),
  ];
}

/** 强度 for `model` ('' is the kernel's default one): 应用默认, 沿用内核配置 and the efforts it takes, plus a saved one; every effort while its efforts are unknown. */
export function effortOptions(models: readonly WireKernelModel[] | null, model: string, saved: string): Opt[] {
  const m = models?.find((x) => (model ? x.id === model : x.default));
  if (!m) return RUNTIME_EFFORT;
  return RUNTIME_EFFORT.filter((o) => o.value === '' || o.value === 'inherit' || o.value === saved || m.efforts.includes(o.value as WireEffortLevel));
}

export const SVC: Opt[] = [
  { value: 'anthropic', label: 'Anthropic API' },
  { value: 'deepseek', label: 'DeepSeek' },
  { value: 'xai', label: 'Grok / xAI' },
  { value: 'openai', label: 'OpenAI API' },
  { value: 'compatible', get label() { return i18next.t('settings:fields.svc.compatible'); } },
  { value: 'pi_catalog', get label() { return i18next.t('settings:fields.svc.piCatalog'); } },
  { value: 'chatgpt', get label() { return i18next.t('settings:fields.svc.chatgpt'); } },
];

/** model_backends.py LISTS_OWN_MODELS: the services whose list is their own /models; Pi's offline catalog lists the others. */
export const listsOwnModels = (svc: string) => svc === 'compatible' || svc === 'chatgpt';

/** The API key row of a compatible API on this machine: a key, or Pi's runtime auth_source local_no_auth. */
export const keyOptions = (acct: unknown): Opt[] => [
  { value: acct === 'existing_login' ? 'existing_login' : 'api_key', label: 'API Key' },
  { value: 'local_no_auth', label: i18next.t('settings:fields.noKey') },
];

/** The hosts integration.py takes a keyless connection on. */
export function isLoopback(url: string): boolean {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** The 模型 row's line for a catalog model: context │ output │ images │ thinking │ priced. */
export function modelCaps(m: WireCatalogModel): string {
  if (m.context_window == null) return '';
  return [
    i18next.t('settings:fields.caps.context', { n: formatTokens(m.context_window) }),
    m.max_tokens != null && i18next.t('settings:fields.caps.maxOut', { n: formatTokens(m.max_tokens) }),
    m.input?.includes('image') && i18next.t('settings:fields.caps.images'),
    m.reasoning && i18next.t('settings:fields.caps.thinking'),
    m.priced ? i18next.t('settings:fields.caps.priced') : i18next.t('settings:fields.caps.unpriced'),
  ]
    .filter(Boolean)
    .join(' │ ');
}

/** The 测试连接 result: kernel │ service │ model │ time │ tokens │ cost, the null ones left out. */
export function modelTestText(r: WireModelTest): string {
  const t = r.tokens;
  return [
    KERNEL_LABEL[r.kernel] ?? r.kernel,
    r.provider && (SVC.find((o) => o.value === r.provider)?.label ?? r.provider),
    r.model,
    `${r.elapsed_ms} ms`,
    t && `${t.input_tokens + t.cache_read_input_tokens + t.cache_creation_input_tokens + t.output_tokens} tokens`,
    r.cost_usd != null && `$${r.cost_usd.toFixed(4)}`,
  ]
    .filter(Boolean)
    .join(' │ ');
}

/** 思考强度: the model's own levels, after 模型默认 (the route's effort, else off). */
export const thinkOptions = (levels: readonly ThinkingLevel[]): Opt[] => [{ value: '', label: i18next.t('settings:fields.modelDefault') }, ...levels.map((l) => ({ value: l, label: level(l) }))];

/** pi-ai getSupportedThinkingLevels of a thinking model without a level map, which a compatible API's model is. */
export const COMPATIBLE_THINKING: readonly ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high'];

export function runtimeVals(w: WireRuntimePublic): Vals {
  const routes = Object.fromEntries(
    ROUTES.flatMap((p) => {
      const r = w.routes[p];
      const id = routeIds(p);
      const kernel = r.follows_main ? '' : r.backend === 'acp' ? `acp:${r.acp_agent ?? ''}` : r.backend;
      return [[id.kernel, kernel], [id.model, r.follows_main ? '' : (r.model ?? '')], [id.effort, r.follows_main ? '' : (r.effort ?? '')]];
    }),
  );
  const unpriced = Object.fromEntries(Object.entries(UNPRICED).map(([id, half]) => [id, w.unpriced_usd_per_mtok[half]]));
  return {
    ...Object.fromEntries(Object.entries(RUNTIME_FIELD).filter(([, key]) => key !== 'routes' && key !== 'unpriced_usd_per_mtok').map(([id, key]) => [id, w[key]])),
    mainEffort: w.effort ?? '',
    ...routes,
    ...unpriced,
  } as Vals;
}

/** The saved `routes` of the route cells: a row on 跟随主内核 has no entry, and an empty model or effort is null. */
function routesBody(v: Vals): Partial<Record<WireRoutePurpose, WireRoute>> {
  const out: Partial<Record<WireRoutePurpose, WireRoute>> = {};
  for (const p of ROUTES) {
    const id = routeIds(p);
    const kernel = String(v[id.kernel] ?? '');
    if (!kernel) continue;
    const acp = kernel.startsWith('acp:');
    out[p] = {
      backend: (acp ? 'acp' : kernel) as WireRoute['backend'],
      acp_agent: acp ? kernel.slice(4) : null,
      model: String(v[id.model] ?? '') || null,
      effort: (String(v[id.effort] ?? '') || null) as WireRoute['effort'],
    };
  }
  return out;
}

/** The connection rows show the provider picked in `svc` (a draft may name another one than the saved). */
export function modelVals(w: WireModelSettings, provider: ModelProvider = w.provider): Vals {
  const cfg = w.backends[provider];
  return {
    svc: provider,
    apiBase: cfg?.base_url ?? '',
    chatModel: cfg?.model ?? '',
    think: cfg?.reasoning_effort ?? '',
    ctxWindow: cfg?.context_window ?? null,
    maxOut: cfg?.max_output_tokens ?? null,
    images: cfg?.supports_images ?? null,
    reasoning: cfg?.reasoning ?? null,
    piProvider: cfg?.pi_provider ?? '',
  };
}

/** Picked files and folders go into the body as the bridge's handle, which it swaps for the path. */
export type Handles = Partial<Record<string, PickedHandle>>;

export function runtimeBody(w: WireRuntimePublic, changes: Vals, handles: Handles = {}): Partial<WireRuntimeSettings> {
  const patch: Record<string, unknown> = {};
  for (const [id, v] of Object.entries(changes)) {
    const key = RUNTIME_FIELD[id];
    // The effort select's '' is 应用默认, which agentd stores as null.
    if (key && key !== 'routes' && key !== 'unpriced_usd_per_mtok') patch[key] = key === 'effort' ? v || null : (handles[id] ?? v);
  }
  // `routes` is written whole: the changed cells over the saved rows.
  if (Object.keys(changes).some((id) => RUNTIME_FIELD[id] === 'routes')) patch.routes = routesBody({ ...runtimeVals(w), ...changes });
  if (Object.keys(changes).some((id) => id in UNPRICED)) {
    const v = { ...runtimeVals(w), ...changes };
    patch.unpriced_usd_per_mtok = { input: Number(v.unpricedIn), output: Number(v.unpricedOut) };
  }
  // agentd refuses Codex, ACP and Claude Code with the bundled source, and an app has no local Pi; an ACP agent and Claude Code sign in by themselves.
  // Codex takes no provider but OpenAI and no 本机无需密钥, so Pi's others are dropped.
  const implied: Record<string, unknown> =
    patch.backend === 'acp' || patch.backend === 'claude'
      ? { runtime_source: 'local', auth_source: 'existing_login', provider: '' }
      : patch.backend === 'codex'
        ? { runtime_source: 'local', ...(w.provider === 'openai' ? {} : { provider: '' }), ...(w.auth_source === 'local_no_auth' ? { auth_source: 'existing_login' } : {}) }
        : patch.backend
          ? { runtime_source: 'bundled' }
          : {};
  for (const [key, v] of Object.entries(implied)) if (!(key in patch)) patch[key] = v;
  // Only DeepSeek Harness runs on another auth source than the agent's own login.
  if (patch.acp_agent != null && patch.acp_agent !== 'deepseek-harness') patch.auth_source = 'existing_login';
  return runtimeSettings(w, patch as Partial<WireRuntimeSettings>);
}

/** POST /model/settings: the provider always and the connection keys that changed. */
export function modelsBody(w: WireModelSettings, changes: Vals): Record<string, unknown> {
  const provider = String(changes.svc ?? w.provider);
  const body: Record<string, unknown> = { provider };
  for (const [id, key] of Object.entries(MODEL_FIELD)) if (id in changes) body[key] = changes[id];
  return body;
}

/** A readiness code `/character/runtime` reports in `error`: what it means, and the row that fixes it. */
export interface RuntimeError {
  label: string;
  fix?: { row: string; action: string };
}

type ErrorCode = keyof Resources['settings']['runtimeError'];
type FixAction = keyof Resources['settings']['runtimeFix'];

const fix = (row: string, action: FixAction) => ({
  row,
  get action() {
    return i18next.t(`settings:runtimeFix.${action}`);
  },
});
const err = (code: ErrorCode, f?: RuntimeError['fix']): RuntimeError => ({
  get label() {
    return i18next.t(`settings:runtimeError.${code}`);
  },
  ...(f ? { fix: f } : {}),
});

const API_KEY = fix('apikey', 'apiKey');
const API_BASE = fix('apiBase', 'apiBase');
const ACCT = fix('acct', 'acct');
const LOGIN = fix('kernelLogin', 'login');
const PROVIDER = fix('provider', 'provider');
const EXE = fix('exe', 'exe');
const RUNSRC_FIX = fix('runsrc', 'runsrc');
const CONNECTION = fix('svc', 'connection');
const ACP_AGENT = fix('acpAgent', 'acpAgent');

/** Every code integration.py, settings.py and available_backends() send (character_agent). */
export const RUNTIME_ERROR: Readonly<Record<string, RuntimeError>> = {
  native_login_required: err('native_login_required'),
  missing_api_key: err('missing_api_key', API_KEY),
  credentials_rejected: err('credentials_rejected'),
  usage_limit: err('usage_limit'),
  subscription_sharing_usage_limit_exceeded: err('subscription_sharing_usage_limit_exceeded'),
  subscription_sharing_usage_unavailable: err('subscription_sharing_usage_unavailable'),
  sign_in_required: err('sign_in_required'),
  plan_usage_not_enabled: err('plan_usage_not_enabled'),
  runtime_version_not_verified: err('runtime_version_not_verified'),
  runtime_protocol_unavailable: err('runtime_protocol_unavailable'),
  sdk_protocol_unavailable: err('sdk_protocol_unavailable'),
  sdk_policy_capability_missing: err('sdk_policy_capability_missing'),
  sdk_effort_capability_missing: err('sdk_effort_capability_missing'),
  codex_model_catalog_unavailable: err('codex_model_catalog_unavailable'),
  provider_profile_requires_api_key: err('provider_profile_requires_api_key', API_KEY),
  local_runtime_missing: err('local_runtime_missing', EXE),
  bundled_runtime_missing: err('bundled_runtime_missing', RUNSRC_FIX),
  runtime_missing: err('runtime_missing'),
  plugin_off: err('plugin_off'),
  runtime_discovery_pending: err('runtime_discovery_pending'),
  runtime_probe_pending: err('runtime_probe_pending'),
  character_context_unavailable: err('character_context_unavailable'),
  product_login_required: err('product_login_required', LOGIN),
  product_login_checking: err('product_login_checking'),
  product_login_not_selected: err('product_login_not_selected', ACCT),
  login_pending: err('login_pending'),
  login_denied: err('login_denied', LOGIN),
  login_timeout: err('login_timeout', LOGIN),
  login_rejected: err('login_rejected'),
  login_failed: err('login_failed', LOGIN),
  browser_unavailable: err('browser_unavailable'),
  deepseek_desktop_missing: err('deepseek_desktop_missing'),
  logout_failed: err('logout_failed'),
  logout_unsupported: err('logout_unsupported'),
  unknown_auth_method: err('unknown_auth_method'),
  local_node_missing: err('local_node_missing', EXE),
  pi_provider_model_required: err('pi_provider_model_required', PROVIDER),
  pi_connection_missing: err('pi_connection_missing', CONNECTION),
  acp_agent_missing: err('acp_agent_missing', ACP_AGENT),
  acp_auth_required: err('acp_auth_required', LOGIN),
  missing_anthropic_api_key: err('missing_anthropic_api_key', API_KEY),
  missing_provider_api_key: err('missing_provider_api_key', API_KEY),
  unsupported_anthropic_endpoint: err('unsupported_anthropic_endpoint', API_BASE),
  unsupported_openai_endpoint: err('unsupported_openai_endpoint', API_BASE),
  secret_store_unavailable: err('secret_store_unavailable'),
  credential_permissions: err('credential_permissions', API_KEY),
  runtime_settings_unreadable: err('runtime_settings_unreadable'),
  local_no_auth_requires_compatible: err('local_no_auth_requires_compatible', PROVIDER),
  unauthenticated_provider_requires_loopback: err('unauthenticated_provider_requires_loopback', API_BASE),
  native_login_requires_native_provider: err('native_login_requires_native_provider', ACCT),
  select_model: err('select_model', fix('chatModel', 'chatModel')),
  credentials_missing: err('credentials_missing', API_KEY),
  pi_model_unavailable: err('pi_model_unavailable'),
  pi_runtime_unavailable: err('pi_runtime_unavailable'),
  sdk_startup_timeout: err('sdk_startup_timeout'),
  pi_runner_error: err('pi_runner_error'),
  pi_node_version_mismatch: err('pi_node_version_mismatch', RUNSRC_FIX),
};

/** An unknown code still reads as a sentence; the code itself goes into the tooltip. */
export const RUNTIME_ERROR_UNKNOWN: RuntimeError = err('unknown');
