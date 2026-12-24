// `GET /character/runtime` in agentd's shape; the page's `demo=` picks a variant.
import type { CharacterRuntimeResponse } from '../bridge/agentd-routes.generated';
import type { WireRuntimePublic } from '../domain/wire';
import { WIRE_RUNTIME } from './fixtures';
import { ACP_GONE } from './fixtures/acpAgents';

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

/** `GET /character/runtime`; `demo=kernel` and `kernel-off` sign the selected Codex out, `demo=pi` runs Pi on the saved Anthropic key, `demo=nomodel` the same without the key, `demo=chatgpt` on the ChatGPT subscription, `demo=using` Codex on the app's sign-in while the CLI is signed out, and `demo=background-using` and `background-out` give the background work to a Claude Code signed out in the terminal, with and without the app's own sign-in, `demo=acp` runs an ACP agent, `acp-gone` one no longer on this computer, and `acp-none` finds no ACP agent. */
export function runtime(demo: string | null): WireRuntimePublic & Pick<CharacterRuntimeResponse, 'provider_profiles'> {
  if (demo === 'pi') return { ...PUBLIC, backend: 'pi', runtime_source: 'bundled', provider: 'anthropic', auth_source: 'api_key' };
  if (demo === 'nomodel') return { ...runtime('pi'), ready: false, error: 'pi_connection_missing' };
  if (demo === 'chatgpt') return { ...PUBLIC, backend: 'pi', runtime_source: 'bundled' };
  if (demo === 'using') return { ...runtime('kernel'), ready: true, error: null, routes: { ...PUBLIC.routes, chat: { ...PUBLIC.routes.chat, using: { backend: 'codex', auth_source: 'product_login', email: 'me@example.com' } } } };
  if (demo === 'background-using' || demo === 'background-out') {
    const moved = demo === 'background-using';
    return {
      ...PUBLIC,
      background: { backend: 'claude', acp_agent: null, runtime_source: 'local', executable: null, auth_source: 'existing_login', provider: '', model: '', effort: null },
      available_backends: [...PUBLIC.available_backends, { id: 'claude', title: 'Claude Code', available: true, reason: null }],
      installed_runtimes: [...PUBLIC.installed_runtimes, { ...PUBLIC.installed_runtimes[0]!, backend: 'claude', path: '/opt/homebrew/bin/claude', version: '2.1.0', authenticated: false, login_command: "'/opt/homebrew/bin/claude' auth login" }],
      routes: { ...PUBLIC.routes, background: { backend: 'claude', ready: moved, error: moved ? null : 'native_login_required', using: moved ? { backend: 'claude', auth_source: 'product_login', email: null } : null } },
    };
  }
  if (demo === 'acp' || demo === 'acp-gone' || demo === 'acp-none') {
    const gone = demo === 'acp-gone';
    const error = gone ? 'acp_agent_missing' : null;
    return {
      ...PUBLIC,
      ...(demo !== 'acp-none' && { backend: 'acp', acp_agent: gone ? ACP_GONE.id : 'opencode', selected_runtime: null, ready: !gone, error,
        routes: { ...PUBLIC.routes, chat: { backend: 'acp', ready: !gone, error, using: null } } }),
      available_backends: [...PUBLIC.available_backends, { id: 'acp', title: 'ACP', available: demo !== 'acp-none', reason: demo === 'acp-none' ? 'runtime_missing' : null }],
    };
  }
  if (demo !== 'kernel' && demo !== 'kernel-off') return PUBLIC;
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

/** integration.py configure(): the executable belongs to the kernel it was picked for; the reply is the whole public(). */
export function putRuntime(demo: string | null, b: Record<string, unknown>) {
  const moved = 'backend' in b && b.backend !== savedRuntime(demo).backend ? { executable: null } : {};
  put = { ...put, ...moved, ...b } as typeof put;
  return savedRuntime(demo);
}
