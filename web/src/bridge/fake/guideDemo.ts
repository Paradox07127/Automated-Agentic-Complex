import type { AgenticComplexBridge, AgentdResponse, BridgeError, CharacterEntry, HttpMethod, OnboardingOps, PermissionState, SettingValue } from '../protocol';
import type { WireRuntimePublic, WireVoiceBase, WireVoiceBaseModel } from '../../domain/wire';
import { hashQuery } from '../../ui/pageQuery';
import type { LocalKernel } from '../../pages/settings/api';
import type { WireModelSettings } from '../../pages/settings/wire';
import type { PermissionKind } from '../../../../protocol/ui-bridge/shell.mts';

// The guide's views in the browser preview (`?demo=`, `?state=`): what the shell and agentd answer in each.

/** The step each view opens on; the steps before it count as passed. */
const STEP: Record<string, number> = {
  chat: 2, 'chat-ok': 2, 'chat-off': 2, 'chat-key': 2, 'chat-local': 2, 'chat-login': 2, 'agentd-off': 2,
  voice: 3, 'voice-loading': 3, 'voice-nochar': 3, 'voice-novoice': 3, 'voice-granted': 3,
  done: 4, 'done-todo': 4,
};

const CONNECTED = new Set(['chat-ok', 'voice', 'voice-loading', 'voice-nochar', 'voice-novoice', 'voice-granted', 'done']);

function demoOps(base: OnboardingOps): OnboardingOps {
  let warm: Promise<void> | null = null;
  return {
    ...base,
    state: async () => {
      const state = hashQuery().get('state');
      if (state === 'loading') return new Promise<never>(() => {});
      if (state === 'error') throw { code: 'offline', detail: '' } satisfies BridgeError;
      warm ??= (async () => {
        for (let i = 1; i < (STEP[hashQuery().get('demo') ?? ''] ?? 1); i += 1) await base.advance();
      })();
      await warm;
      return base.state();
    },
  };
}

/** The views on a kernel of this machine. */
const LOCAL = new Set(['chat-local', 'chat-login']);

/** The view's saved values: 和她对话 off on chat-off, on elsewhere; the other kernels' plug-in on where one is picked. */
function demoSaved(demo: string | null, saved: Record<string, SettingValue>): Record<string, SettingValue> {
  return { ...saved, 'plugins.light_ai': demo !== 'chat-off', 'plugins.harness_bridge': LOCAL.has(demo ?? ''), mute: false, tts: 'local' };
}

/** The view's account: one ChatGPT sign-in with a model once connected, none before; DeepSeek without a key on chat-key. */
function demoModels(demo: string | null, m: WireModelSettings): WireModelSettings {
  if (demo === 'chat-key') return { ...m, provider: 'deepseek' };
  const connected = CONNECTED.has(demo ?? '');
  return {
    ...m,
    provider: 'chatgpt',
    backends: { ...m.backends, chatgpt: { ...m.backends.chatgpt, model: connected ? 'gpt-6.2-sol' : '' } },
    chatgpt: connected
      ? { active: 'demo', pending: false, error: null, profiles: [{ id: 'demo', email: 'me@example.com', connected: true, sharing: false }] }
      : { active: null, pending: false, error: null, profiles: [] },
  };
}

/** The view's kernels on this machine: Claude Code signed out, DeepSeek Harness not installed; Codex signed out too on chat-login. */
function demoKernels(demo: string | null, found: LocalKernel[]): LocalKernel[] {
  if (found.length) return found;
  return [
    { backend: 'codex', acp_agent: null, name: 'Codex', version: '0.130.0', state: demo === 'chat-login' ? 'signed_out' : 'ready' },
    { backend: 'claude', acp_agent: null, name: 'Claude Code', version: '2.1.0', state: 'signed_out' },
    { backend: 'acp', acp_agent: 'deepseek-harness', name: 'DeepSeek Harness', version: null, state: 'missing' },
  ];
}

/** The view's kernel: Codex, not signed in on chat-login. */
function demoRuntime(demo: string | null, r: WireRuntimePublic): WireRuntimePublic {
  if (demo !== 'chat-login') return r;
  return { ...r, auth_source: 'product_login', ready: false, error: 'product_login_required', product_login: { pending: null, error: null, detail: null, accounts: { codex: { signed_in: false, email: null, plan: null } } } };
}

/** The view's base model: 35 % there on voice-loading, all of it on voice-granted and done, else not downloaded. */
function demoVoiceBase(demo: string | null): WireVoiceBase {
  const bytes_total = 2_636_117_526;
  if (demo === 'voice-loading') return { state: 'downloading', fraction: 0.35, bytes_done: bytes_total * 0.35, bytes_total, reason: null };
  return { state: demo === 'voice-granted' || demo === 'done' ? 'ready' : 'absent', fraction: null, bytes_done: null, bytes_total, reason: null };
}

/** The view's permissions: on voice the microphone refused and input monitoring never asked. */
function demoPerms(demo: string | null, s: Partial<Record<PermissionKind, PermissionState>>): Partial<Record<PermissionKind, PermissionState>> {
  if (demo === 'voice') return { ...s, microphone: 'denied', inputMonitoring: 'notDetermined' };
  if (demo === 'voice-granted') return { ...s, microphone: 'granted', inputMonitoring: 'granted' };
  return s;
}

/** The view's roster: empty on char-empty and voice-nochar, her voice gone on voice-novoice. */
function demoRoster(demo: string | null, list: CharacterEntry[]): CharacterEntry[] {
  if (demo === 'char-empty' || demo === 'voice-nochar') return [];
  if (demo === 'voice-novoice') return list.map((c) => (c.active ? { ...c, voice: false } : c));
  return list;
}

/** `base` as the guide's `?demo=` view finds it; agentd is down on agentd-off. */
export function guideDemo(base: AgenticComplexBridge): AgenticComplexBridge {
  const demo = () => hashQuery().get('demo');
  const off = () => demo() === 'agentd-off', { request } = base.agentd;
  const answer = (method: HttpMethod, path: string, body: unknown): unknown => {
    if (method !== 'GET') return body;
    if (path === '/model/settings') return demoModels(demo(), body as WireModelSettings);
    if (path === '/character/runtime') return demoRuntime(demo(), body as WireRuntimePublic);
    if (path === '/character/local-kernels') return { kernels: demoKernels(demo(), (body as { kernels: LocalKernel[] }).kernels) };
    if (path === '/voice/base' && !(body as WireVoiceBaseModel).in_use) return { ...(body as WireVoiceBaseModel), in_use: true, ...demoVoiceBase(demo()) };
    return body;
  };
  return {
    ...base,
    onboarding: demoOps(base.onboarding),
    character: { ...base.character, list: async () => demoRoster(demo(), await base.character.list()) },
    permissions: { ...base.permissions, status: async () => demoPerms(demo(), await base.permissions.status()) },
    settings: { ...base.settings, read: () => base.settings.read().then((s) => ({ ...s, saved: demoSaved(demo(), s.saved) })) },
    agentd: {
      connection: async () => (off() ? 'offline' : base.agentd.connection()),
      request: async <T,>(method: HttpMethod, path: string, body?: unknown, headers?: Parameters<AgenticComplexBridge['agentd']['request']>[3]): Promise<AgentdResponse<T>> => {
        if (off()) return { status: 0, body: null, error: { code: 'offline' } as BridgeError };
        const r = await request<T>(method, path, body, headers);
        return r.body == null || r.status >= 300 ? r : { ...r, body: answer(method, path, r.body) as T };
      },
    },
  };
}
