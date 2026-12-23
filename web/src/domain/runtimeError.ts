// What each readiness code `/character/runtime` reports means, and the settings row that fixes it.
import i18next, { tKey } from '../i18n';
import { codeText } from './errorText';
import type { Resources } from '../../../protocol/i18n/resources';

export interface RuntimeError {
  label: string;
  fix?: { row: string; action: string };
}

/** The settings row that fixes a code, with the words of the key that goes there. */
const FIX: Partial<Record<string, readonly [row: string, action: keyof Resources['settings']['runtimeFix']]>> = {
  missing_api_key: ['apikey', 'apiKey'],
  provider_profile_requires_api_key: ['apikey', 'apiKey'],
  local_runtime_missing: ['exe', 'exe'],
  bundled_runtime_missing: ['runsrc', 'runsrc'],
  product_login_required: ['kernelLogin', 'login'],
  product_login_not_selected: ['acct', 'acct'],
  login_denied: ['kernelLogin', 'login'],
  login_timeout: ['kernelLogin', 'login'],
  login_failed: ['kernelLogin', 'login'],
  local_node_missing: ['exe', 'exe'],
  pi_provider_model_required: ['provider', 'provider'],
  pi_connection_missing: ['svc', 'connection'],
  pi_models_unreadable: ['svc', 'connection'],
  acp_agent_missing: ['acpAgent', 'acpAgent'],
  acp_agent_unlockable: ['svc', 'connection'],
  acp_auth_required: ['kernelLogin', 'login'],
  missing_anthropic_api_key: ['apikey', 'apiKey'],
  missing_provider_api_key: ['apikey', 'apiKey'],
  unsupported_anthropic_endpoint: ['apiBase', 'apiBase'],
  credential_permissions: ['apikey', 'apiKey'],
  model_no_tools: ['chatModel', 'chatModel'],
  local_no_auth_requires_compatible: ['provider', 'provider'],
  unauthenticated_provider_requires_loopback: ['apiBase', 'apiBase'],
  native_login_requires_native_provider: ['acct', 'acct'],
  select_model: ['chatModel', 'chatModel'],
  credentials_missing: ['apikey', 'apiKey'],
  pi_node_version_mismatch: ['runsrc', 'runsrc'],
};

/** What `settings:runtimeError` or codeText says of `code`; undefined for a code neither names. */
export function runtimeError(code: string): RuntimeError | undefined {
  const key = `settings:runtimeError.${code}`;
  const label = i18next.exists(key) ? tKey(key) : codeText(code);
  if (label === null) return undefined;
  const fix = FIX[code];
  return { label, ...(fix && { fix: { row: fix[0], action: i18next.t(`settings:runtimeFix.${fix[1]}`) } }) };
}

/** An unknown code still reads as a sentence; the code itself goes into the tooltip. */
export const runtimeErrorOr = (code: string): RuntimeError => runtimeError(code) ?? { label: i18next.t('settings:runtimeError.unknown') };
