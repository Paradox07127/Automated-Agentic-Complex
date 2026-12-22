// Settings page reads and writes in agentd's shapes, plus the demo stand-in for the native settings schema.
// `?demo=…` reaches these handlers only from the fake bridge.
import { itemKey, optionKey } from '../../../protocol/i18n/settings-keys.mts';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import type { SettingValue } from '../bridge/protocol';
import { VOICE_PROVIDERS } from '../domain/voiceState';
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
type Slide = Required<Pick<SchemaRow, 'min' | 'max' | 'step' | 'format'>>;
/** `key` is the config.json item (or `plugins.<id>`) whose label the row shows; `options` its values. */
type Row = [id: string, group: string, key: string, def: SettingValue, restart: SchemaRow['restart'], options?: string[] | Slide];
const DEG = (max: number): Slide => ({ min: -max, max, step: 0.5, format: 'degrees' });
const NOTIFY = ['sound', 'card', 'silent'];

export const ROWS: Row[] = [
  // AI 对话 has a row but no registry entry: the 插件 group shows no switch for it.
  ...PLUGINS.map((p): Row => [pluginKey(p.id), 'plugins', pluginKey(p.id), p.default, 'backend']),
  ['mute', 'speak', 'mute', false, 'none'],
  ['voice_volume', 'speak', 'voice_volume', 1, 'none', { min: 0, max: 1, step: 0.05, format: 'percent' }],
  ['micDevice', 'speak', 'mic_device', '', 'none'],
  ['proactive', 'speak', 'interaction_preset', 'balanced', 'none', ['quiet', 'balanced', 'active']],
  ['speakUp', 'speak', 'proactive_speech', true, 'none'],
  ['n_done', 'general', 'notify_done', 'card', 'none', NOTIFY],
  ['n_appr', 'general', 'notify_approval', 'sound', 'none', NOTIFY],
  ['n_err', 'general', 'notify_error', 'sound', 'none', NOTIFY],
  ['n_brief', 'general', 'notify_brief', 'card', 'none', NOTIFY],
  ['n_remind', 'general', 'notify_reminder', 'sound', 'none', NOTIFY],
  ['sysnotify', 'general', 'system_notifications', true, 'none'],
  ['uiLang', 'general', 'ui_language', 'system', 'none', ['system', 'zh-Hans', 'en', 'ja']],
  ['capHide', 'speak', 'hide_on_screen_capture', true, 'none'],
  ['switchTitle', 'speak', 'switch_title', true, 'none'],
  ['avatar_click', '@character', 'avatar_click', 'interact', 'none', ['interact', 'quick_input']],
  ['hk_ptt', 'keys', 'voice_hotkey', '右⌥', 'none'],
  ['hk_talk', 'keys', 'hotkey_talk', '', 'none'],
  ['hk_quick', 'keys', 'hotkey_quick_input', '⌃⌥Space', 'none'],
  ['hk_look', 'keys', 'hotkey_look', '⌃⌥L', 'none'],
  ['hk_hide', 'keys', 'hotkey_toggle_avatar', '⌃⌥H', 'none'],
  ['hk_pass', 'keys', 'hotkey_click_through', '⌃⌥P', 'none'],
  ['hk_wheel', 'keys', 'hotkey_radial_menu', '⌃⌥R', 'none'],
  ['hk_sel', 'keys', 'hotkey_selection', '⌃⌥S', 'none'],
  ['wintext', 'privacy', 'share_window_text', false, 'none'],
  ['grain', 'privacy', 'screen_context_level', 'focused', 'none', ['status', 'focused', 'window']],
  ['web', 'privacy', 'share_page_text', false, 'none'],
  ['typing', 'privacy', 'share_typed_text', false, 'none'],
  ['actions', 'privacy', 'share_actions', false, 'none'],
  ['agent_sessions', 'privacy', 'share_agent_sessions', false, 'none'],
  ['shot', 'privacy', 'share_screenshots', false, 'none'],
  ['bgshot', 'privacy', 'share_background_screenshots', false, 'none'],
  ['keys', 'privacy', 'sense_input_counts', true, 'none'],
  ['mask', 'privacy', 'redact_sensitive', true, 'none'],
  ['login', 'about', 'launch_at_login', true, 'none'],
  ['update', 'about', 'auto_update_check', true, 'none'],
  ['updateChannel', 'about', 'update_channel', 'stable', 'none', ['stable', 'beta']],
  ['liveAppearance', 'services', 'live_appearance', 'game', 'none', ['game', 'page']],
  ['liveModel', 'services', 'live_provider', 'gpt-realtime-2.1', 'none', ['gpt-realtime-2.1-mini', 'gpt-realtime-2.1']],
  ['liveScope', 'services', 'live_scope', 'display', 'none', ['display', 'window', 'desktop']],
  ['voiceProvider', 'services', 'voice_provider', 'breeze_cpp', 'backend', VOICE_PROVIDERS.map((p) => p.value)],
  ['gsvVariant', 'services', 'gsv_variant', 'v5turbo', 'backend', ['v5turbo', 'v5dev']],
  ['voiceModelSource', 'services', 'voice_model_source', 'auto', 'none', ['auto', 'huggingface', 'hf_mirror']],
  ['voiceInlineSounds', 'services', 'voice_inline_sounds', true, 'none'],
  ['appTheme', 'display', 'app_theme', 'system', 'none', ['system', 'light', 'dark']],
  ['winBg', 'display', 'window_background', 'glass', 'none', ['glass', 'opaque']],
  ['glassAlpha', 'display', 'window_glass_alpha', 55, 'none', { min: 35, max: 75, step: 1, format: 'points' }],
  ['reduceMotion', 'display', 'reduce_motion', 'system', 'none', ['system', 'on']],
  ['uiZoom', 'display', 'ui_zoom', 100, 'none', { min: 90, max: 125, step: 1, format: 'points' }],
  ['beh.stay', '@character', 'stay_mode', 'roam', 'none', ['stay', 'roam']],
  ['beh.framing', '@character', 'framing', 'full', 'none', ['full', 'bust']],
  ['rnd.fps', '@character', 'render_fps', '60', 'none', ['120', '60', '45', '30']],
  ['beh.sit', '@character', 'sit_on_windows', true, 'none'], ['beh.push', '@character', 'allow_window_push', false, 'none'], ['beh.lean', '@character', 'lean_on_edges', true, 'none'], ['beh.mouse', '@character', 'look_at_cursor', true, 'none'],
  ['beh.touch', '@character', 'touch_regions', true, 'none'], ['beh.pat', '@character', 'head_pat', true, 'none'],
  ['beh.pinch', '@character', 'cheek_pinch', false, 'none'], ['beh.greet', '@character', 'greet_on_resume', true, 'none'],
  ['beh.inertia', '@character', 'drag_inertia', true, 'none'], ['beh.physics', '@character', 'render_secondary_motion', true, 'avatar'],
  ['beh.importedPhysics', '@character', 'render_imported_physics', true, 'avatar'],
  ['beh.clothLightness', '@character', 'render_cloth_lightness', 0, 'avatar', { min: 0, max: 1, step: 0.05, format: 'percent' }],
  ['beh.steps', '@character', 'step_sounds', true, 'none'],
  ['beh.stepsVolume', '@character', 'step_sounds_volume', 1, 'none', { min: 0, max: 2, step: 0.05, format: 'percent' }],
  ['beh.stepsGround', '@character', 'step_sounds_ground', 'wood', 'none', ['wood', 'concrete']],
  ['beh.mood', '@character', 'state_affects_behavior', true, 'none'], ['beh.face', '@character', 'speech_expressions', true, 'avatar'],
  ['beh.watch', '@character', 'render_facing_mode', 'auto', 'none', ['auto', 'front', 'side', 'back']],
  ['beh.rail', '@character', 'desktop_presence', true, 'none'], ['beh.bubble', '@character', 'desktop_bubble', true, 'none'],
  ['beh.bubbleOpacity', '@character', 'desktop_bubble_opacity', 0.9, 'none', { min: 0.6, max: 1, step: 0.05, format: 'percent' }],
  ['beh.hint', '@character', 'desktop_hover_hints', true, 'none'],
  ['rnd.yaw', '@character', 'render_camera_yaw', 0, 'none', DEG(180)], ['rnd.pitch', '@character', 'render_camera_pitch', 0, 'none', DEG(20)], ['rnd.aa', '@character', 'render_aa', 'taa', 'avatar', ['ssaa', 'taa', 'smaa', 'off']],
  ['rnd.shadow', '@character', 'render_shadow', '1024', 'avatar', ['2048', '1024', '512']],
  ['rnd.scale', '@character', 'render_scale', 1, 'avatar', { min: 0.5, max: 1, step: 0.01, format: 'percent' }],
  ['rnd.detail', '@character', 'render_model_detail', '100', 'avatar', ['100', '75', '50']],
  ['rnd.texLimit', '@character', 'render_texture_limit', '0', 'avatar', ['0', '1024', '512']],
  ['rnd.selfShadow', '@character', 'render_self_shadow', true, 'avatar'],
  ['rnd.lights', '@character', 'render_extra_lights', true, 'avatar'],
  ['rnd.bloom', '@character', 'render_bloom', true, 'avatar'],
  ['rnd.particles', '@character', 'render_particles', true, 'avatar'],
  ['rnd.texture', '@character', 'render_texture_filter', '4', 'avatar', ['1', '2', '4', '8', '16']],
  ['rnd.quality', '@character', 'render_quality', 'high', 'none', ['ultra', 'high', 'medium', 'low', 'light', 'custom']],
  ['rnd.sharpen', '@character', 'render_sharpen', 0, 'avatar', { min: 0, max: 1, step: 0.05, format: 'percent' }],
  ['rnd.batt', '@character', 'battery_low_fps', true, 'none'],
  ['rnd.outline', '@character', 'render_outline', 'original', 'none', ['original', 'subtle', 'contrast']],
  ['rnd.lightYaw', '@character', 'render_light_yaw', 0, 'none', { min: -180, max: 180, step: 1, format: 'degrees' }],
  ['rnd.lightPitch', '@character', 'render_light_pitch', 0, 'none', { min: -60, max: 60, step: 1, format: 'degrees' }],
  ['rnd.lightStrength', '@character', 'render_light_strength', 1, 'none', { min: 0.25, max: 2, step: 0.05, format: 'percent' }],
  ['rnd.ground', '@character', 'render_ground_shadow', 'cast', 'none', ['off', 'contact', 'cast']],
  ['rnd.dof', '@character', 'render_dof', 'off', 'none', ['off', 'closeup']],
  ['rnd.weather', '@character', 'render_weather', 'clear', 'none', ['clear', 'rain', 'snow']], ['rnd.weatherLevel', '@character', 'render_weather_intensity', 0.6, 'none', { min: 0, max: 1, step: 0.05, format: 'percent' }],
  ['rnd.zoom', '@character', 'render_camera_zoom', 1, 'none', { min: 1, max: 4, step: 0.05, format: 'percent' }], ['rnd.sway', '@character', 'render_camera_sway', false, 'none'],
  ['rnd.closeup', '@character', 'render_camera_auto_closeup', 'off', 'none', ['off', 'session']], ['rnd.track', '@mmd', 'render_camera_track', 'stage', 'none', ['off', 'stage']],
  ['rnd.bustYaw', '@character', 'bust_camera_yaw', 0, 'none', DEG(180)], ['rnd.bustPitch', '@character', 'bust_camera_pitch', 0, 'none', DEG(30)],
  ['rnd.bustDistance', '@character', 'bust_camera_distance', 1, 'none', { min: 0.5, max: 3, step: 0.05, format: 'percent' }],
  ['rnd.bustFov', '@character', 'bust_camera_fov', 35, 'none', { min: 20, max: 60, step: 1, format: 'degrees' }],
  ['rnd.bustHead', '@character', 'bust_head', 0.62, 'none', { min: 0.4, max: 0.75, step: 0.01, format: 'percent' }],
  ['rnd.bustSize', '@character', 'bust_size', 1, 'none', { min: 0.5, max: 2, step: 0.05, format: 'percent' }],
  ['rnd.bustRise', '@character', 'bust_rise', 0, 'none', { min: 0, max: 0.7, step: 0.01, format: 'percent' }],
  ['rnd.bustCover', '@character', 'bust_cover_taskbar', false, 'none'],
  ['rnd.bustEdge', '@character', 'bust_edge', 'auto', 'none', ['auto', 'fade', 'cut']],
];

const DESTRUCTIVE = new Set(['wintext', 'web', 'typing', 'agent_sessions', 'shot', 'bgshot']);

/** A row's name and an option's in the display language, as app/electron/src/common/settings.ts reads them. */
const itemLabel = (key: string) => tKey(itemKey(key));
const optionLabel = (key: string, value: string) => tKey(optionKey(key, value));

const DEMO_SCHEMA: SchemaRow[] = ROWS.map(([id, group, key, def, restart, options]) => ({
  id,
  group,
  get label() {
    return itemLabel(key);
  },
  kind: Array.isArray(options) ? 'select' : options ? 'slider' : typeof def === 'boolean' ? 'toggle' : group === 'keys' ? 'hotkey' : 'text',
  ...(Array.isArray(options)
    ? {
        options: options.map((value) => ({
          value,
          get label() {
            return optionLabel(key, value);
          },
        })),
      }
    : options),
  ...(DESTRUCTIVE.has(id) ? { destructive: true } : {}),
  default: def,
  restart,
}));

/** What the demo user changed from the defaults: reads text from windows and pages, attaches screenshots. */
const DEMO_SAVED: Record<string, SettingValue> = { wintext: true, web: true, shot: true };

/** The voice provider each voice demo speaks through. */
const DEMO_VOICE: Readonly<Record<string, string>> = {
  'voice-builtin': 'gsv_cpp', 'voice-builtin-base': 'gsv_cpp', 'voice-builtin-nomodel': 'gsv_cpp',
  'voice-breeze': 'breeze_cpp', 'voice-breeze-none': 'breeze_cpp',
  'voice-breeze-mine': 'breeze_cpp', 'voice-breeze-en': 'breeze_cpp', 'voice-breeze-ja': 'breeze_cpp',
  'voice-api': 'gsv_api', 'voice-api-empty': 'gsv_api', 'voice-openai': 'openai_speech', 'voice-sync': 'gsv_remote', 'voice-breeze-api': 'breeze_api',
};

/** The native settings a shell would serve; `configerr` fails like an unreadable config.json. */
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
const FIELDS: BlacklistField[] = ['bundle_ids', 'app_names', 'domains', 'title_patterns'];
const ALLOW_FIELDS: AllowField[] = ['bundle_ids', 'app_names', 'domains'];
const MODES: Array<WireBlacklist['mode']> = ['allow', 'deny'];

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
      if (typeof b.provider !== 'string' || !(b.provider in MODELS.backends)) return bad('invalid_provider');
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
    handler: ({ body }) => {
      const id = obj(body).profile_id;
      if (id != null && !CHATGPT.profiles.some((p) => p.id === id)) return bad('unknown_profile');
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
      const b = obj(body);
      if (b.list === 'allow') {
        if (!ALLOW_FIELDS.includes(b.field as AllowField) || typeof b.value !== 'string') return bad('invalid_payload');
        const list = BLACKLIST.allow[b.field as AllowField];
        const added = !list.includes(b.value);
        if (added) list.push(b.value);
        return ok({ added, deleted: { events: 0, context: 0, observations: 0 } });
      }
      if (!FIELDS.includes(b.field as BlacklistField) || typeof b.value !== 'string' || typeof b.delete_existing !== 'boolean') return bad('invalid_payload');
      const list = BLACKLIST[b.field as BlacklistField] as string[];
      const added = !list.includes(b.value);
      if (added) list.push(b.value);
      const n = b.delete_existing ? 3 : 0;
      return ok({ added, deleted: { events: n, context: 0, observations: n ? 1 : 0 } });
    },
  },
  {
    method: 'DELETE',
    path: '/blacklist',
    handler: ({ body }) => {
      const b = obj(body);
      const allow = b.list === 'allow';
      if (!(allow ? ALLOW_FIELDS : FIELDS).includes(b.field as AllowField) || typeof b.value !== 'string') return bad('invalid_payload');
      const list = (allow ? BLACKLIST.allow[b.field as AllowField] : BLACKLIST[b.field as BlacklistField]) as string[];
      const i = list.indexOf(b.value);
      if (i >= 0) list.splice(i, 1);
      return ok({ removed: i >= 0 });
    },
  },
  { method: 'POST', path: '/blacklist/defaults', handler: () => ok({ added: 2 }) },
  {
    method: 'POST',
    path: '/blacklist/mode',
    handler: ({ body }) => {
      const m = obj(body).mode;
      if (!MODES.includes(m as WireBlacklist['mode'])) return bad('invalid_payload');
      BLACKLIST.mode = m as WireBlacklist['mode'];
      return ok({ mode: BLACKLIST.mode });
    },
  },
  {
    method: 'DELETE',
    path: '/observation',
    handler: ({ query }) => {
      const range = query.get('range');
      if (range !== '15m' && range !== '1h' && range !== 'today') return bad('invalid_range');
      const n = { '15m': 4, '1h': 17, today: 63 }[range];
      return ok({ events: n, context: Math.round(n / 2), observations: range === '15m' ? 0 : 2, facts: range === 'today' ? 1 : 0, episodes: 0 });
    },
  },
  { method: 'DELETE', path: '/attention', handler: () => ok({ deleted: 1180, trace_deleted: 96 }) },
  {
    method: 'POST',
    path: '/integrations/hooks/disconnect',
    handler: ({ body }) => {
      const b = obj(body);
      if (Object.keys(b).length !== 1 || b.target !== 'claude') return bad('invalid_target');
      return ok({ target: b.target, installed: false });
    },
  },
  { method: 'GET', path: '/agent/scopes', handler: () => ok({ scopes: SCOPES }) },
  { method: 'GET', path: '/agent/web-search', handler: () => ok({ provider: null, url: null, key_set: false }) },
  {
    method: 'POST',
    path: '/agent/scopes',
    handler: ({ body }) => {
      const b = obj(body);
      // workspace.py create_scope: roots or files, the output folder optional.
      if (Object.keys(b).some((k) => !['roots', 'output_root', 'files'].includes(k)) || !(b.roots ?? b.files)) return bad('invalid_scope');
      return { status: 201, body: { files: [], ...SCOPES[0], unsupported: [], scope_id: 'a1b2c3d4e5f60718293a4b5c6d7e8f90', created_at: NOW / 1000, expires_at: NOW / 1000 + 86_400 } };
    },
  },
  { method: 'POST', path: '/agent/scopes/:id/revoke', handler: () => ok({ revoked: true }) },
];
