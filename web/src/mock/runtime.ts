// `GET /character/runtime` in agentd's shape; the page's `demo=` picks a variant.
import type { CharacterRuntimeResponse } from '../bridge/agentd-routes.generated';
import type { WireRuntimePublic } from '../domain/wire';
import { WIRE_RUNTIME } from './fixtures';

const feature = (implemented: boolean, reason: string | null = null, enabled?: boolean) => ({ implemented, ...(enabled === undefined ? {} : { enabled }), reason });

/** character_agent/services/capabilities.py describe() for the selected Codex; public()'s `capabilities`. */
const CAPABILITIES = {
  backend: WIRE_RUNTIME.backend,
  authenticated: true,
  entry_supported: true,
  task_verified: null,
  features: {
    domain_tools: feature(true),
    automatic_memory_observation_proactive: feature(true),
    goal_and_job_interaction: feature(true),
    memory_write_and_journal: feature(true),
    native_shell: feature(true, 'kernel_own_tools', true),
    clarification_and_approval: feature(true, 'product_request_inbox', WIRE_RUNTIME.interactive_tools),
    native_resume: feature(false, 'product_checkpoints_only'),
    parallel_background_tasks: feature(true),
    native_computer_use: feature(false, 'computer_route_unavailable'),
    // Codex searches with its own web_search; agentd's web_fetch reads pages.
    web_access: { implemented: true, enabled: WIRE_RUNTIME.web_access !== 'off', mode: WIRE_RUNTIME.web_access, reason: null,
      search_via: WIRE_RUNTIME.web_access === 'off' ? null : 'kernel',
      fetch_via: WIRE_RUNTIME.web_access === 'search_and_fetch' ? 'agentd' : null, backend_required: false },
  },
};

const profile = (id: string, title: string, base_url: string, docs: string) => ({
  id, title, base_url, docs, harness: 'pi', auth_source: 'api_key',
});

/** integration.py public() for the selected Codex; provider_profiles is providers.py catalog(). */
const PUBLIC = {
  ...WIRE_RUNTIME,
  capabilities: CAPABILITIES as unknown as WireRuntimePublic['capabilities'],
  provider_profiles: [
    profile('xai', 'Grok / xAI', 'https://api.x.ai/v1', 'https://docs.x.ai/developers/tools/function-calling'),
    profile('deepseek', 'DeepSeek', 'https://api.deepseek.com', 'https://api-docs.deepseek.com/'),
  ],
};

/** `GET /character/runtime`; `demo=logged-out`, `kernel` and `kernel-off` sign the selected Codex out, `demo=pi` runs Pi on the saved Anthropic key (`demo=usage` the same with $5 and 2M token daily caps) `demo=nomodel` the same without the key, and `demo=chatgpt` on the ChatGPT subscription. */
export function runtime(demo: string | null): WireRuntimePublic & Pick<CharacterRuntimeResponse, 'provider_profiles'> {
  if (demo === 'pi') return { ...PUBLIC, backend: 'pi', runtime_source: 'bundled', provider: 'anthropic', auth_source: 'api_key' };
  if (demo === 'nomodel') return { ...runtime('pi'), ready: false, error: 'pi_connection_missing' };
  if (demo === 'usage') return { ...PUBLIC, backend: 'pi', runtime_source: 'bundled', provider: 'anthropic', auth_source: 'api_key', daily_budget_usd: 5, daily_token_cap: 2_000_000 };
  if (demo === 'chatgpt') return { ...PUBLIC, backend: 'pi', runtime_source: 'bundled' };
  if (demo !== 'logged-out' && demo !== 'kernel' && demo !== 'kernel-off') return PUBLIC;
  const out = (r: WireRuntimePublic['installed_runtimes'][number]) => (r.backend === 'codex' ? { ...r, authenticated: false } : r);
  return {
    ...PUBLIC,
    ready: false,
    error: 'native_login_required',
    installed_runtimes: WIRE_RUNTIME.installed_runtimes.map(out),
    selected_runtime: WIRE_RUNTIME.selected_runtime && out(WIRE_RUNTIME.selected_runtime),
  };
}

/** What the demo user saved, over the demo's own; a new bridge starts without it. */
let put: Partial<WireRuntimePublic> = {};
export const forgetRuntime = () => void (put = {});

/** `GET /character/runtime` with what was saved. */
export const savedRuntime = (demo: string | null) => ({ ...runtime(demo), ...put });

/** integration.py configure(): the executable belongs to the kernel it was picked for, and `routes` names only the rows off the main kernel; the reply is the whole public(). */
export function putRuntime(demo: string | null, b: Record<string, unknown> & { routes?: Record<string, object> }) {
  const moved = 'backend' in b && b.backend !== savedRuntime(demo).backend ? { executable: null } : {};
  const routes = b.routes && Object.fromEntries(Object.entries(WIRE_RUNTIME.routes).map(([p, main]) => [p, b.routes![p] ? { ...main, ...b.routes![p], follows_main: false } : main]));
  put = { ...put, ...moved, ...b, ...(routes && { routes }) } as typeof put;
  return savedRuntime(demo);
}
