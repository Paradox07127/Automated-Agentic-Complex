import type { BridgeError, CharacterEntry, OnboardingOps, PermissionKind, PermissionState, SettingValue } from '../../bridge';
import type { DemoState } from '../../shell/demo';
import type { WireRuntimePublic, WireVoiceBase } from '../../domain/wire';
import type { WireModelSettings } from '../settings/wire';
import type { LocalKernel } from './useGuideSettings';

// The browser preview's views (`?demo=`); the native guide never reads them.

/** The step each view opens on; the steps before it count as passed. */
const STEP: Record<string, number> = {
  char: 2, 'char-empty': 2,
  chat: 3, 'chat-ok': 3, 'chat-off': 3, 'chat-key': 3, 'chat-local': 3, 'chat-login': 3, 'agentd-off': 3,
  voice: 4, 'voice-loading': 4, 'voice-nochar': 4, 'voice-novoice': 4, 'voice-granted': 4,
  done: 5, 'done-todo': 5,
};

const CONNECTED = new Set(['chat-ok', 'voice', 'voice-loading', 'voice-nochar', 'voice-novoice', 'voice-granted', 'done']);

/** The fake bridge's guide per `?demo=` / `?state=`. */
export function demoOps(base: OnboardingOps, demo: string | null, state: DemoState | null): OnboardingOps {
  let warm: Promise<void> | null = null;
  return {
    state: async () => {
      if (state === 'loading') return new Promise<never>(() => {});
      if (state === 'error') throw { code: 'offline', detail: '' } satisfies BridgeError;
      warm ??= (async () => {
        for (let i = 1; i < (STEP[demo ?? ''] ?? 1); i += 1) await base.advance();
      })();
      await warm;
      return base.state();
    },
    advance: (opts) => base.advance(opts),
    back: () => base.back(),
    goto: (step) => base.goto(step),
    skip: () => base.skip(),
    complete: (end) => base.complete(end),
  };
}

/** The view's agentd: down on agentd-off. */
export const demoAgentdOff = (demo: string | null) => demo === 'agentd-off';

/** The views on a kernel of this machine. */
const LOCAL = new Set(['chat-local', 'chat-login']);

/** The view's saved values: 和她对话 off on chat-off, on elsewhere; the other kernels' plug-in on where one is picked. */
export function demoSaved(demo: string | null, saved: Record<string, SettingValue>): Record<string, SettingValue> {
  return { ...saved, 'plugins.light_ai': demo !== 'chat-off', 'plugins.harness_bridge': LOCAL.has(demo ?? ''), mute: false, tts: 'local' };
}

/** The view's account: one ChatGPT sign-in with a model once connected, none before; DeepSeek without a key on chat-key. */
export function demoModels(demo: string | null, m: WireModelSettings): WireModelSettings {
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
export function demoKernels(demo: string | null, found: LocalKernel[]): LocalKernel[] {
  if (found.length) return found;
  return [
    { backend: 'codex', acp_agent: null, name: 'Codex', version: '0.130.0', state: demo === 'chat-login' ? 'signed_out' : 'ready' },
    { backend: 'claude', acp_agent: null, name: 'Claude Code', version: '2.1.0', state: 'signed_out' },
    { backend: 'acp', acp_agent: 'deepseek-harness', name: 'DeepSeek Harness', version: null, state: 'missing' },
  ];
}

/** The view's kernel: Codex, not signed in on chat-login. */
export function demoRuntime(demo: string | null, r: WireRuntimePublic): WireRuntimePublic {
  if (demo !== 'chat-login') return r;
  return { ...r, auth_source: 'product_login', ready: false, error: 'product_login_required', product_login: { pending: null, error: null, detail: null, accounts: { codex: { signed_in: false, email: null, plan: null } } } };
}

/** The view's base model: 35 % there on voice-loading, all of it on voice-granted and done, else not downloaded. */
export function demoVoiceBase(demo: string | null, found: WireVoiceBase | null): WireVoiceBase | null {
  if (found) return found;
  const bytes_total = 2_636_117_526;
  if (demo === 'voice-loading') return { state: 'downloading', fraction: 0.35, bytes_done: bytes_total * 0.35, bytes_total, reason: null };
  return { state: demo === 'voice-granted' || demo === 'done' ? 'ready' : 'absent', fraction: null, bytes_done: null, bytes_total, reason: null };
}

/** The view's permissions: on voice the microphone refused and input monitoring never asked. */
export function demoPerms(demo: string | null, s: Partial<Record<PermissionKind, PermissionState>>): Partial<Record<PermissionKind, PermissionState>> {
  if (demo === 'voice') return { ...s, microphone: 'denied', inputMonitoring: 'notDetermined' };
  if (demo === 'voice-granted') return { ...s, microphone: 'granted', inputMonitoring: 'granted' };
  return s;
}

/** The view's roster: empty on char-empty and voice-nochar, her voice gone on voice-novoice. */
export function demoRoster(demo: string | null, list: CharacterEntry[]): CharacterEntry[] {
  if (demo === 'char-empty' || demo === 'voice-nochar') return [];
  if (demo === 'voice-novoice') return list.map((c) => (c.active ? { ...c, voice: false } : c));
  return list;
}
