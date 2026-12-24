// What each readiness code `/character/runtime` reports means, and the settings row that fixes it.
import i18next, { tKey } from '../i18n';
import { codeText } from './errorText';
import type { Resources } from '../../../protocol/i18n/resources';

export interface RuntimeError {
  label: string;
  fix?: { row: string; action: string };
}

/** What an engine that cannot run needs: `wait`, nothing (it passes, or is no fault of the engine); a sign-in; a setting nobody made. */
type Kind = 'wait' | 'signIn' | 'notSet' | 'fault';

/** Each code's kind, the settings row that fixes it and the words of the key that goes there. */
const CODES: Partial<Record<string, readonly [kind: Kind, row?: string, action?: keyof Resources['settings']['runtimeFix']]>> = {
  runtime_discovery_pending: ['wait'],
  product_login_checking: ['wait'],
  login_pending: ['wait'],
  character_context_unavailable: ['wait'],
  native_login_required: ['signIn'],
  sign_in_required: ['signIn'],
  login_rejected: ['signIn'],
  product_login_required: ['signIn', 'kernelLogin', 'login'],
  login_denied: ['signIn', 'kernelLogin', 'login'],
  login_timeout: ['signIn', 'kernelLogin', 'login'],
  login_failed: ['signIn', 'kernelLogin', 'login'],
  acp_auth_required: ['signIn', 'kernelLogin', 'login'],
  product_login_not_selected: ['notSet', 'acct', 'acct'],
  select_model: ['notSet', 'chatModel', 'chatModel'],
  pi_provider_model_required: ['notSet', 'provider', 'provider'],
  pi_connection_missing: ['notSet', 'svc', 'connection'],
  pi_models_unreadable: ['notSet', 'svc', 'connection'],
  acp_agent_missing: ['notSet', 'acpAgent', 'acpAgent'],
  acp_agent_unlockable: ['fault', 'svc', 'connection'],
  missing_api_key: ['notSet', 'apikey', 'apiKey'],
  missing_anthropic_api_key: ['notSet', 'apikey', 'apiKey'],
  missing_provider_api_key: ['notSet', 'apikey', 'apiKey'],
  provider_profile_requires_api_key: ['notSet', 'apikey', 'apiKey'],
  local_runtime_missing: ['fault', 'exe', 'exe'],
  local_node_missing: ['fault', 'exe', 'exe'],
  credential_permissions: ['fault', 'apikey', 'apiKey'],
  local_no_auth_requires_compatible: ['fault', 'provider', 'provider'],
  unauthenticated_provider_requires_loopback: ['fault', 'apiBase', 'apiBase'],
  native_login_requires_native_provider: ['fault', 'acct', 'acct'],
  pi_node_version_mismatch: ['fault', 'runsrc', 'runsrc'],
};

export const runtimeKind = (code: string | null): Kind => (code && CODES[code]?.[0]) || 'fault';

/** What `settings:runtimeError` or codeText says of `code`; undefined for a code neither names. */
export function runtimeError(code: string): RuntimeError | undefined {
  const key = `settings:runtimeError.${code}`;
  const label = i18next.exists(key) ? tKey(key) : codeText(code);
  if (label === null) return undefined;
  const [, row, action] = CODES[code] ?? [];
  return { label, ...(row && action && { fix: { row, action: i18next.t(`settings:runtimeFix.${action}`) } }) };
}

/** An unknown code still reads as a sentence; the code itself goes into the tooltip. */
export const runtimeErrorOr = (code: string): RuntimeError => runtimeError(code) ?? { label: i18next.t('settings:runtimeError.unknown') };
