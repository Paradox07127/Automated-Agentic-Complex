// What each readiness code `/character/runtime` reports means, and the settings row that fixes it.
import i18next from '../i18n';
import type { Resources } from '../../../protocol/i18n/resources';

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
  model_no_tools: err('model_no_tools', fix('chatModel', 'chatModel')),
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
