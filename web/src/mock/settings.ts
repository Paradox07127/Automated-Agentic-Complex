// Settings page reads and writes in agentd's shapes, plus the demo stand-in for the native settings schema.
import { itemKey, optionKey } from '../../../protocol/i18n/settings-keys.mts';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { type Setting, SETTINGS } from '../../../protocol/settings/settings.generated.mts';
import type { SettingValue } from '../bridge/protocol';
import type { AllowField, BlacklistField, WireBlacklist, WireProductLogin } from '../domain/wire';
import type { Native, SchemaRow } from '../pages/settings/native';
import { tKey } from '../i18n';
import { pluginKey } from '../shell/plugins';
import type { ModelProvider, WireChatgpt, WireModelSettings, WireModelTest, WireScope } from '../pages/settings/wire';
import { atS, KERNEL_MODELS, NOW } from './fixtures';
import { ACP_AGENTS, ACP_INSTALL } from './fixtures/acpAgents';
import { CATALOG, CHATGPT, MODELS } from './fixtures/modelSettings';
import { runtime } from './runtime';
import { hashQuery } from '../ui/pageQuery';
import type { MockResponse, MockRoute } from './types';
import { bad, obj, ok } from './respond';

// ---- native settings (rows of the registry and the character page) ----
/** A stored hot key as the page's key caps. */
const caps = (name: string) => name.replace('right_option', '右⌥').replace('control+', '⌃').replace('option+', '⌥').replace(/[a-z]+$/, (k) => k[0]!.toUpperCase() + k.slice(1));

/** A row's name and an option's in the display language, as app/electron/src/common/settings.ts reads them. */
const itemLabel = (key: string) => tKey(itemKey(key));
const optionLabel = (key: string, value: string) => tKey(optionKey(key, value));

/** Rows the demo lists elsewhere than the table, by the row each group follows: 恢复默认设置 names what it changes in this order. */
const FOLLOWING: Readonly<Record<string, readonly string[]>> = {
  sysnotify: ['uiLang'], switchTitle: ['avatar_click'], 'beh.push': ['beh.lean'], 'rnd.lightStrength': ['rnd.ground'], 'rnd.closeup': ['rnd.track'],
  'beh.inertia': ['beh.physics', 'beh.importedPhysics', 'beh.clothLightness', 'beh.steps', 'beh.stepsVolume', 'beh.stepsGround'], 'rnd.texture': ['rnd.quality', 'rnd.sharpen'],
};
const MOVED = Object.values(FOLLOWING).flat();

const DEMO_SCHEMA: SchemaRow[] = [
  ...PLUGINS.map((p): Setting => ({ key: pluginKey(p.id), id: pluginKey(p.id), group: 'plugins', kind: 'toggle', default: p.default, restart: 'backend' })),
  ...SETTINGS.filter((s) => !MOVED.includes(s.id)).flatMap((s) => [s, ...(FOLLOWING[s.id] ?? []).map((id) => SETTINGS.find((r) => r.id === id)!)]),
].map((s) => ({
  id: s.id,
  group: s.group,
  get label() {
    return itemLabel(s.key);
  },
  kind: s.kind === 'choice' || s.kind === 'dropdown' ? 'select' : s.kind,
  ...(s.kind === 'choice' || s.kind === 'dropdown'
    ? {
        options: s.options.map((value) => ({
          value,
          get label() {
            return optionLabel(s.key, value);
          },
        })),
      }
    : s.kind === 'slider' ? { min: s.min, max: s.max, step: s.step, format: s.format } : {}),
  ...(s.revoke ? { destructive: true } : {}),
  default: s.kind === 'hotkey' ? caps(s.default) : s.default,
  restart: s.restart,
}));

/** What the demo user changed from the defaults: reads text from windows and pages, attaches screenshots. */
const DEMO_SAVED: Record<string, SettingValue> = { wintext: true, web: true, shot: true };

/** The voice provider each voice demo speaks through. */
const DEMO_VOICE: Readonly<Record<string, string>> = {
  'voice-builtin': 'gsv_cpp', 'voice-builtin-base': 'gsv_cpp', 'voice-builtin-nomodel': 'gsv_cpp',
  'voice-api': 'gsv_api', 'voice-api-empty': 'gsv_api', 'voice-openai': 'openai_speech', 'voice-sync': 'gsv_remote', 'voice-breeze-api': 'breeze_api',
};

export async function demoNative(demo: string | null): Promise<Native> {
  if (demo === 'configerr') throw { code: 'config_unreadable', detail: 'config.json' };
  const voice = DEMO_VOICE[demo ?? ''];
  const saved = {
    ...Object.fromEntries(DEMO_SCHEMA.map((r) => [r.id, r.default])), ...DEMO_SAVED, ...(demo === 'pending' ? { web: false } : {}), ...(voice ? { voiceProvider: voice } : {}),
  };
  return { rows: Object.fromEntries(DEMO_SCHEMA.map((r) => [r.id, r])), saved, statuses: {} };
}

/** `plugins=all` or `plugins=daily_brief,personal_agent` in the page URL: those plug-ins read as on; `-dance` reads one as off. */
export function demoPlugins(q: string | null): Record<string, boolean> {
  if (!q) return {};
  const ids = q.split(',');
  const on = q === 'all' ? PLUGINS.map((p) => p.id as string) : ids;
  return Object.fromEntries(
    PLUGINS.flatMap((p): Array<[string, boolean]> => (on.includes(p.id) ? [[pluginKey(p.id), true]] : ids.includes(`-${p.id}`) ? [[pluginKey(p.id), false]] : [])),
  );
}

// ---- agentd ----

/** model_auth.py: a ChatGPT sign-in waits in the browser until it completes or is canceled. */
let signingIn = false;

/** The ChatGPT accounts; `demo=chatgpt` has saved ones. */
const chatgpt = (demo: string | null): WireChatgpt => ({ ...(demo === 'chatgpt' ? CHATGPT : MODELS.chatgpt), pending: signingIn });

/** `GET /model/settings`; `demo=chatgpt` uses the subscription with the saved accounts. */
function models(demo: string | null): WireModelSettings {
  return { ...MODELS, ...(demo === 'chatgpt' ? { provider: 'chatgpt' } : {}), chatgpt: chatgpt(demo) };
}

/** `POST /model/test` (api/settings.py _model_test): Pi calls its main connection and reports usage; another kernel runs a review task without it. */
function modelTest(kernel: string): WireModelTest {
  const pi = kernel === 'pi';
  return {
    ok: true,
    kernel,
    provider: pi ? MODELS.provider : null,
    model: MODELS.backends[MODELS.provider].model,
    elapsed_ms: 812,
    tokens: pi ? { input_tokens: 1180, output_tokens: 12, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } : null,
    cost_usd: pi ? 0.0012 : null,
    served_context_window: null,
  };
}

/** model_auth.py: an unknown id is refused, a known one acts on that account only. */
function account(body: unknown, act: (p: WireChatgpt['profiles'][number]) => void, answer: unknown = CHATGPT): MockResponse {
  const id = obj(body).profile_id;
  const p = CHATGPT.profiles.find((x) => x.id === id);
  if (!p) return bad('unknown_profile');
  act(p);
  return ok(answer);
}

const BLACKLIST: WireBlacklist = {
  version: 1,
  bundle_ids: ['com.1password.1password', 'com.apple.keychainaccess', 'com.tencent.xinWeChat'],
  app_names: ['明日方舟：终末地'],
  domains: ['icbc.com.cn', 'alipay.com', 'mail.qq.com'],
  title_patterns: [],
  incognito: true,
  mode: 'deny',
  allow: { bundle_ids: ['com.microsoft.VSCode'], app_names: ['Terminal'], domains: ['github.com'] },
} as unknown as WireBlacklist;
type BlacklistEntry = { list?: 'deny'; field: BlacklistField; value: string } | { list: 'allow'; field: AllowField; value: string };
const listOf = (b: BlacklistEntry): string[] => (b.list === 'allow' ? BLACKLIST.allow[b.field] : BLACKLIST[b.field]!);

const SCOPES: WireScope[] = [
  {
    scope_id: '5c0be1f2a3d4e5f60718293a4b5c6d7e',
    revision: 1,
    roots: [{ path: '/Users/lin/Documents/周报' }],
    output: { path: '/Users/lin/Documents/demo-app 产物' },
    created_at: atS(9, 10),
    expires_at: null,
    revoked: false,
  },
];

const SIGNED_OUT: WireProductLogin = { pending: null, error: null, detail: null, accounts: {} };

export const routes: MockRoute[] = [
  { method: 'GET', path: '/character/runtime', handler: ({ query }) => ok(runtime(query.get('demo'))) },
  { method: 'GET', path: '/character/local-kernels', handler: () => ok({ kernels: [] }) },
  { method: 'GET', path: '/character/acp/agents', handler: () => ok(ACP_AGENTS) },
  {
    method: 'GET',
    path: '/character/models',
    handler: ({ query }) => {
      const r = KERNEL_MODELS[query.get('kernel') ?? ''];
      return r ? ok(r) : { status: 503, body: { error: 'models_unavailable' } };
    },
  },
  {
    method: 'POST',
    path: '/character/acp/install',
    handler: ({ body }) => {
      const id = obj(body).agent_id;
      return ACP_AGENTS.agents.some((a) => a.id === id && a.source !== 'local') ? ok({ ...ACP_INSTALL, agent_id: id }) : bad('acp_install_unsupported');
    },
  },
  { method: 'POST', path: '/character/login/start', handler: () => ok({ ...SIGNED_OUT, pending: { backend: 'codex', acp_agent: null } }) },
  { method: 'POST', path: '/character/login/cancel', handler: () => ok(SIGNED_OUT) },
  { method: 'POST', path: '/character/login/logout', handler: () => ok(SIGNED_OUT) },
  { method: 'GET', path: '/model/settings', handler: ({ query }) => ok(models(query.get('demo'))) },
  {
    method: 'POST',
    path: '/model/settings',
    handler: ({ body }) => {
      const b = obj(body);
      // agentd: a body of only the provider and a key writes that key slot and keeps the active provider.
      const keyOnly = ('api_key' in b || b.clear_key === true) && Object.keys(b).every((k) => ['provider', 'pi_provider', 'api_key', 'clear_key'].includes(k));
      if (keyOnly) return ok({ ...MODELS, key_cleared: false });
      // agentd: a stored key never follows the address to another host.
      const cfg = MODELS.backends[b.provider as ModelProvider];
      const host = (url: unknown) => (typeof url === 'string' && URL.canParse(url) ? new URL(url).hostname : '');
      const cleared = cfg.has_key && typeof b.base_url === 'string' && !('api_key' in b) && host(b.base_url) !== host(cfg.base_url);
      return ok({
        ...MODELS,
        provider: b.provider,
        backends: cleared ? { ...MODELS.backends, [b.provider as ModelProvider]: { ...cfg, has_key: false } } : MODELS.backends,
        key_cleared: cleared,
      });
    },
  },
  { method: 'POST', path: '/model/test', handler: () => ok(modelTest(runtime(hashQuery().get('demo')).backend)) },
  { method: 'POST', path: '/model/catalog', handler: () => ok(CATALOG) },
  {
    method: 'POST',
    path: '/model/chatgpt/start',
    handler: () => {
      signingIn = true;
      return ok(chatgpt(hashQuery().get('demo')));
    },
  },
  {
    method: 'POST',
    path: '/model/chatgpt/cancel',
    handler: () => {
      signingIn = false;
      return ok(chatgpt(hashQuery().get('demo')));
    },
  },
  { method: 'POST', path: '/model/chatgpt/select', handler: ({ body }) => account(body, (p) => void (CHATGPT.active = p.id)) },
  { method: 'POST', path: '/model/chatgpt/logout', handler: ({ body }) => account(body, (p) => Object.assign(p, { connected: false, sharing: false }), { revoked: true }) },
  // A copy, as agentd's reply is: the list is mutated in place below.
  { method: 'GET', path: '/blacklist', handler: () => ok(structuredClone(BLACKLIST)) },
  {
    method: 'POST',
    path: '/blacklist',
    handler: ({ body }) => {
      const b = body as BlacklistEntry & { delete_existing?: boolean };
      const list = listOf(b);
      const added = !list.includes(b.value);
      if (added) list.push(b.value);
      return ok({ added, deleted: b.delete_existing ? { events: 3, context: 0, observations: 1 } : { events: 0, context: 0, observations: 0 } });
    },
  },
  {
    method: 'DELETE',
    path: '/blacklist',
    handler: ({ body }) => {
      const b = body as BlacklistEntry;
      const list = listOf(b);
      const i = list.indexOf(b.value);
      if (i >= 0) list.splice(i, 1);
      return ok({ removed: i >= 0 });
    },
  },
  { method: 'POST', path: '/blacklist/defaults', handler: () => ok({ added: 2 }) },
  { method: 'POST', path: '/blacklist/mode', handler: ({ body }) => ok({ mode: (BLACKLIST.mode = obj(body).mode as WireBlacklist['mode']) }) },
  {
    method: 'DELETE',
    path: '/observation',
    handler: ({ query }) => {
      const range = query.get('range') as '15m' | '1h' | 'today';
      const n = { '15m': 4, '1h': 17, today: 63 }[range];
      return ok({ events: n, context: Math.round(n / 2), observations: range === '15m' ? 0 : 2, facts: range === 'today' ? 1 : 0, episodes: 0 });
    },
  },
  { method: 'DELETE', path: '/attention', handler: () => ok({ deleted: 1180, trace_deleted: 96 }) },
  { method: 'POST', path: '/integrations/hooks/disconnect', handler: () => ok({ target: 'claude', installed: false }) },
  { method: 'GET', path: '/agent/scopes', handler: () => ok({ scopes: SCOPES }) },
  { method: 'GET', path: '/agent/web-search', handler: () => ok({ provider: null, url: null, key_set: false }) },
  { method: 'POST', path: '/agent/scopes', handler: () => ok({ files: [], ...SCOPES[0], unsupported: [], scope_id: 'a1b2c3d4e5f60718293a4b5c6d7e8f90', created_at: NOW / 1000, expires_at: NOW / 1000 + 86_400 }, 201) },
  { method: 'POST', path: '/agent/scopes/:id/revoke', handler: () => ok({ revoked: true }) },
];
