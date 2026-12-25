// `GET /character/runtime` in agentd's shape; the page's `demo=` picks a variant.
import type { CharacterRuntimeResponse } from '../bridge/agentd-routes.generated';
import type { WireRuntimePublic } from '../domain/wire';
import { WIRE_RUNTIME } from './fixtures';
import { ACP_GONE } from './fixtures/acpAgents';

const profile = (id: string, title: string, base_url: string, docs: string) => ({
  id, title, base_url, docs, harness: 'pi', auth_source: 'api_key',
});

/** integration.py public() for the selected Codex; provider_profiles is providers.py catalog(). */
const PUBLIC = {
  ...WIRE_RUNTIME,
  // Codex searches with its own web_search; agentd's web_fetch reads pages.
  web: { search_via: 'kernel' as const, fetch_via: null, backend_required: false },
  provider_profiles: [
    profile('xai', 'Grok / xAI', 'https://api.x.ai/v1', 'https://docs.x.ai/developers/tools/function-calling'),
    profile('deepseek', 'DeepSeek', 'https://api.deepseek.com', 'https://api-docs.deepseek.com/'),
  ],
};

/** The routes while one engine does the chat and the background work. */
const both = (backend: WireRuntimePublic['backend'], error: string | null = null): WireRuntimePublic['routes'] => {
  const route = { backend, ready: error === null, error, local: false, using: null };
  return { chat: route, background: route };
};

/** `GET /character/runtime`; `demo=kernel` and `kernel-off` sign the selected Codex out, `demo=pi` runs Pi on the saved Anthropic key, `demo=nomodel` the same without the key, `demo=chatgpt` on the ChatGPT subscription, `demo=using` Codex on the app's sign-in while the CLI is signed out, and `demo=background-using` and `background-out` give the background work to a Claude Code signed out in the terminal, with and without the app's own sign-in, `demo=acp` runs an ACP agent, `acp-gone` one no longer on this computer, and `acp-none` finds no ACP agent. */
export function runtime(demo: string | null): WireRuntimePublic & Pick<CharacterRuntimeResponse, 'provider_profiles'> {
  if (demo === 'pi') return { ...PUBLIC, backend: 'pi', runtime_source: 'bundled', provider: 'anthropic', auth_source: 'api_key', routes: both('pi') };
  if (demo === 'nomodel') return { ...runtime('pi'), ready: false, error: 'pi_connection_missing', routes: both('pi', 'pi_connection_missing') };
  if (demo === 'chatgpt') return { ...PUBLIC, backend: 'pi', runtime_source: 'bundled', routes: both('pi') };
  if (demo === 'using') return { ...runtime('kernel'), ready: true, error: null, routes: { ...PUBLIC.routes, chat: { ...PUBLIC.routes.chat, using: { backend: 'codex', auth_source: 'product_login', email: 'me@example.com' } } } };
  if (demo === 'background-using' || demo === 'background-out') {
    const moved = demo === 'background-using';
    return {
      ...PUBLIC,
      background: { backend: 'claude', acp_agent: null, runtime_source: 'local', executable: null, auth_source: 'existing_login', provider: '', model: '', effort: null },
      available_backends: [...PUBLIC.available_backends, { id: 'claude', title: 'Claude Code', available: true, reason: null }],
      installed_runtimes: [...PUBLIC.installed_runtimes, { ...PUBLIC.installed_runtimes[0]!, backend: 'claude', path: '/opt/homebrew/bin/claude', version: '2.1.0', authenticated: false, login_command: "'/opt/homebrew/bin/claude' auth login" }],
      routes: { ...PUBLIC.routes, background: { backend: 'claude', ready: moved, error: moved ? null : 'native_login_required', local: false, using: moved ? { backend: 'claude', auth_source: 'product_login', email: null } : null } },
    };
  }
  if (demo === 'acp' || demo === 'acp-gone' || demo === 'acp-none') {
    const gone = demo === 'acp-gone';
    const error = gone ? 'acp_agent_missing' : null;
    return {
      ...PUBLIC,
      ...(demo !== 'acp-none' && { backend: 'acp', acp_agent: gone ? ACP_GONE.id : 'opencode', selected_runtime: null, ready: !gone, error,
        routes: both('acp', error) }),
      available_backends: [...PUBLIC.available_backends, { id: 'acp', title: 'ACP', available: demo !== 'acp-none', reason: demo === 'acp-none' ? 'runtime_missing' : null }],
    };
  }
  if (demo !== 'kernel' && demo !== 'kernel-off') return PUBLIC;
  const out = (r: WireRuntimePublic['installed_runtimes'][number]) => (r.backend === 'codex' ? { ...r, authenticated: false } : r);
  return {
    ...PUBLIC,
    ready: false,
    error: 'native_login_required',
    routes: both('codex', 'native_login_required'),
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
  const { backend, background, routes } = savedRuntime(demo);
  if ('backend' in b || 'background' in b) put.routes = { chat: 'backend' in b ? both(backend).chat : routes.chat, background: both(background?.backend ?? backend).background };
  return savedRuntime(demo);
}
