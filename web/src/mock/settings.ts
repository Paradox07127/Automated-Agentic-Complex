// Settings page reads and writes in agentd's shapes, plus the demo stand-in for the native settings schema.
// `?demo=…` reaches these handlers only from the fake bridge.
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import type { SettingValue } from '../bridge/protocol';
import { isoWithOffset } from '../domain/units';
import { VOICE_PROVIDERS } from '../domain/voiceState';
import type { AllowField, BlacklistField, WireBlacklist, WireProductLogin, WireSummaryRun } from '../domain/wire';
import type { Native, SchemaRow } from '../pages/settings/native';
import { labelOf } from '../pages/settings/registry';
import { pluginKey } from '../shell/plugins';
import type { WireChatgpt, WireModelSettings, WireModelTest, WireScope } from '../pages/settings/wire';
import { at, atS, KERNEL_MODELS, NOW } from './fixtures';
import { ACP_AGENTS, ACP_INSTALL } from './fixtures/acpAgents';
import { CATALOG, CHATGPT, MODELS } from './fixtures/modelSettings';
import { runtime } from './runtime';
import type { MockResponse, MockRoute } from './types';

const ok = (body: unknown): MockResponse => ({ status: 200, body });
const bad = (error: string): MockResponse => ({ status: 400, body: { error } });
const obj = (body: unknown): Record<string, unknown> => (body != null && typeof body === 'object' ? (body as Record<string, unknown>) : {});

// ---- native settings (rows of the registry and the character page) ----
type Slide = Required<Pick<SchemaRow, 'min' | 'max' | 'step' | 'format'>>;
type Row = [id: string, group: string, label: string, def: SettingValue, restart: SchemaRow['restart'], options?: Array<[string, string]> | Slide];
const DEG = (max: number): Slide => ({ min: -max, max, step: 0.5, format: 'degrees' });
const NOTIFY: Array<[string, string]> = [['sound', '卡片并提示音'], ['card', '仅显示卡片'], ['silent', '不提示']];

const ROWS: Row[] = [
  // AI 对话 has a row but no registry entry: the 插件 group shows no switch for it.
  ...PLUGINS.map((p): Row => [pluginKey(p.id), 'plugins', p.id === 'light_ai' ? 'AI 对话' : labelOf(pluginKey(p.id)), p.default, 'backend']),
  ['mute', 'speak', '静音（仅文字回复）', false, 'none'],
  ['voice_volume', 'speak', '语音音量', 1, 'none', { min: 0, max: 1, step: 0.05, format: 'percent' }],
  ['proactive', 'speak', '主动交互频率', 'balanced', 'none', [['quiet', '静默'], ['balanced', '均衡'], ['active', '高频']]],
  ['speakUp', 'speak', '主动交互', true, 'none'],
  ['n_done', 'general', '完成', 'card', 'none', NOTIFY],
  ['n_appr', 'general', '待批准', 'sound', 'none', NOTIFY],
  ['n_err', 'general', '出错', 'sound', 'none', NOTIFY],
  ['n_brief', 'general', '简短消息', 'card', 'none', NOTIFY],
  ['n_remind', 'general', '提醒', 'sound', 'none', NOTIFY],
  ['sysnotify', 'general', '使用系统通知', true, 'none'],
  ['uiLang', 'general', '界面语言', 'system', 'none', [['system', '跟随系统'], ['zh-Hans', '简体中文'], ['en', 'English'], ['ja', '日本語']]],
  ['capHide', 'speak', '屏幕录制或共享时隐藏', true, 'none'],
  ['switchTitle', 'speak', '切换角色时显示标题动画', true, 'none'],
  ['avatar_click', '@character', '点击角色', 'interact', 'none', [['interact', '角色互动'], ['quick_input', '打开快速输入']]],
  ['hk_ptt', 'keys', '按住语音输入', '右⌥', 'none'],
  ['hk_quick', 'keys', '打开快速输入', '⌃Space', 'none'],
  ['hk_look', 'keys', '触发屏幕识读', '⌃⌥L', 'none'],
  ['hk_hide', 'keys', '显示或隐藏角色', '⌃⌥H', 'none'],
  ['hk_pass', 'keys', '切换全局鼠标穿透', '⌃⌥P', 'none'],
  ['hk_wheel', 'keys', '打开快捷轮盘', '⌃⌥R', 'none'],
  ['hk_sel', 'keys', '读取当前选中文本', '⌃⌥S', 'none'],
  ['wintext', 'privacy', '允许读取窗口文本', false, 'none'],
  ['grain', 'privacy', '屏幕读取粒度', 'focused', 'none', [['status', '仅应用状态'], ['focused', '焦点内容'], ['window', '窗口摘要']]],
  ['web', 'privacy', '允许读取网页正文', false, 'none'],
  ['typing', 'privacy', '允许读取当前输入文本', false, 'none'],
  ['actions', 'privacy', '记录操作时间线', false, 'none'],
  ['agent_sessions', 'privacy', '允许读取智能体会话', false, 'none'],
  ['shot', 'privacy', '屏幕识读时附带截图', false, 'none'],
  ['keys', 'privacy', '记录键鼠交互频次', true, 'none'],
  ['mask', 'privacy', '发送前脱敏敏感信息', true, 'none'],
  ['login', 'about', '登录后自动启动', true, 'none'],
  ['proxy', 'services', '代理', '', 'backend'],
  ['voiceProvider', 'services', '语音合成', 'gsv_cpp', 'backend', VOICE_PROVIDERS.map((p): [string, string] => [p.value, p.label])],
  ['gsvVariant', 'services', '合成档位', 'v5turbo', 'backend', [['v5turbo', '快速 turbo'], ['v5dev', '细腻 dev']]],
  ['appTheme', 'display', '界面主题', 'system', 'none', [['system', '跟随系统'], ['light', '浅色'], ['dark', '深色']]],
  ['winBg', 'display', '窗口背景', 'glass', 'none', [['glass', '磨砂'], ['opaque', '不透明']]],
  ['glassAlpha', 'display', '磨砂强度', 55, 'none', { min: 35, max: 75, step: 1, format: 'points' }],
  ['reduceMotion', 'display', '减弱动态效果', 'system', 'none', [['system', '跟随系统'], ['on', '开启']]],
  ['uiZoom', 'display', '界面缩放', 100, 'none', { min: 90, max: 125, step: 1, format: 'points' }],
  ['beh.stay', '@character', '活动模式', 'roam', 'none', [['stay', '原地停驻'], ['roam', '自由活动']]],
  ['beh.framing', '@character', '展示方式', 'full', 'none', [['full', '全身'], ['bust', '半身']]],
  ['beh.range', '@character', '活动范围', 'fullscreen', 'avatar', [['window', '小窗口'], ['fullscreen', '全屏']]],
  ['rnd.fps', '@character', '帧率上限', '60', 'none', [['60', '60 fps'], ['45', '45 fps'], ['30', '30 fps']]],
  ['beh.sit', '@character', '允许坐在窗口顶部', true, 'none'], ['beh.depth', '@character', '窗口遮挡与探身', true, 'none'], ['beh.push', '@character', '允许角色轻推窗口', false, 'none'], ['beh.lean', '@character', '允许扶靠窗口边缘', true, 'none'], ['beh.mouse', '@character', '注视鼠标指针', true, 'none'],
  ['beh.touch', '@character', '分区域触碰响应', true, 'none'], ['beh.pat', '@character', '头部抚摸互动', true, 'none'],
  ['beh.pinch', '@character', '脸颊捏持互动（按住脸颊拖动）', false, 'none'], ['beh.greet', '@character', '唤醒或解锁时问候', true, 'none'],
  ['beh.inertia', '@character', '拖动惯性', true, 'none'], ['beh.physics', '@character', '头发与衣物物理模拟', true, 'avatar'],
  ['beh.mood', '@character', '角色状态影响行为表现', true, 'none'], ['beh.face', '@character', '语音同步表情', true, 'avatar'],
  ['beh.watch', '@character', '伴随朝向', 'auto', 'none', [['auto', '自动调整'], ['front', '面向用户'], ['side', '侧身 30°'], ['back', '背向（180°）']]],
  ['beh.rail', '@character', '状态图标', true, 'none'], ['beh.bubble', '@character', '对话气泡', true, 'none'],
  ['beh.bubbleOpacity', '@character', '气泡透明度', 0.9, 'none', { min: 0.6, max: 1, step: 0.05, format: 'percent' }],
  ['beh.hint', '@character', '悬浮快捷键提示', true, 'none'],
  ['rnd.yaw', '@character', '水平旋转', 0, 'none', DEG(180)], ['rnd.pitch', '@character', '俯仰角度', 0, 'none', DEG(20)], ['rnd.aa', '@character', '画面增强', 'taa', 'avatar', [['ssaa', '超采样 SSAA'], ['taa', '时域 TAA'], ['off', '关闭']]],
  ['rnd.shadow', '@character', '自阴影精度', '1024', 'avatar', [['2048', '极高（2048）'], ['1024', '高（1024）'], ['512', '中（512）']]],
  ['rnd.texture', '@character', '纹理过滤', '4', 'avatar', [['1', '原作'], ['2', '2×'], ['4', '4×'], ['8', '8×'], ['16', '16×']]],
  ['rnd.quality', '@character', '画质总档', 'high', 'none', [['ultra', '极高'], ['high', '高'], ['medium', '中'], ['low', '低'], ['custom', '自定义']]],
  ['rnd.sharpen', '@character', '锐化', 0, 'avatar', { min: 0, max: 1, step: 0.05, format: 'percent' }],
  ['rnd.batt', '@character', '使用电池供电时降低帧率', true, 'none'],
  ['rnd.outline', '@character', '角色描边', 'original', 'none', [['original', '原作'], ['subtle', '柔和外轮廓'], ['contrast', '增强外轮廓']]],
  ['rnd.lightYaw', '@character', '主光源水平角度', 0, 'none', { min: -180, max: 180, step: 1, format: 'degrees' }],
  ['rnd.lightPitch', '@character', '主光源俯仰角度', 0, 'none', { min: -60, max: 60, step: 1, format: 'degrees' }],
  ['rnd.lightStrength', '@character', '主光源强度', 1, 'none', { min: 0.25, max: 2, step: 0.05, format: 'percent' }],
  ['rnd.ground', '@character', '地面阴影', 'cast', 'none', [['off', '关闭'], ['contact', '接触阴影'], ['cast', '实时投影']]],
  ['rnd.dof', '@character', '景深效果', 'off', 'none', [['off', '关闭'], ['closeup', '仅近景启用']]],
  ['rnd.weather', '@character', '环境天气', 'clear', 'none', [['clear', '晴朗'], ['rain', '降雨'], ['snow', '降雪']]], ['rnd.weatherLevel', '@character', '强度', 0.6, 'none', { min: 0, max: 1, step: 0.05, format: 'percent' }],
  ['scn.mode', '@character', '场景模式', 'off', 'avatar', [['off', '关闭'], ['box', '舞台盒'], ['stage', '展示台']]], ['scn.parallax', '@character', '背景视差', true, 'avatar'],
  ['rnd.zoom', '@character', '镜头缩放', 1, 'none', { min: 1, max: 4, step: 0.05, format: 'percent' }], ['rnd.sway', '@character', '呼吸微动', false, 'none'],
  ['rnd.closeup', '@character', '自动近景切换', 'off', 'none', [['off', '关闭'], ['session', '总览任务进行时']]], ['rnd.track', '@mmd', '舞蹈播放', 'stage', 'none', [['off', '原地'], ['stage', '全屏居中']]],
  ['rnd.bustYaw', '@character', '水平旋转', 0, 'none', DEG(180)], ['rnd.bustPitch', '@character', '俯仰角度', 0, 'none', DEG(30)],
  ['rnd.bustDistance', '@character', '镜头距离', 1, 'none', { min: 0.5, max: 3, step: 0.05, format: 'percent' }],
  ['rnd.bustFov', '@character', '视场角', 35, 'none', { min: 20, max: 60, step: 1, format: 'degrees' }],
];

const DESTRUCTIVE = new Set(['wintext', 'web', 'typing', 'agent_sessions']);
/** Rows typed as text; another string row without options is a hot key. */
const TEXT = new Set(['proxy']);

export const DEMO_SCHEMA: SchemaRow[] = ROWS.map(([id, group, label, def, restart, options]) => ({
  id,
  group,
  label,
  kind: Array.isArray(options) ? 'select' : options ? 'slider' : typeof def === 'boolean' ? 'toggle' : TEXT.has(id) ? 'text' : 'hotkey',
  ...(Array.isArray(options) ? { options: options.map(([value, l]) => ({ value, label: l })) } : options),
  ...(DESTRUCTIVE.has(id) ? { destructive: true } : {}),
  default: def,
  restart,
}));

/** What the demo user changed from the defaults: reads text from windows and pages, attaches screenshots. */
const DEMO_SAVED: Record<string, SettingValue> = { wintext: true, web: true, shot: true };

/** The voice provider each voice demo speaks through. */
const DEMO_VOICE: Readonly<Record<string, string>> = {
  'voice-builtin': 'gsv_cpp', 'voice-builtin-base': 'gsv_cpp', 'voice-builtin-nomodel': 'gsv_cpp',
  'voice-api': 'gsv_api', 'voice-api-empty': 'gsv_api', 'voice-openai': 'openai_speech', 'voice-sync': 'gsv_remote',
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

/** `plugins=all` or `plugins=daily_brief,personal_agent` in the page URL: those plug-ins read as on. */
export function demoPlugins(q: string | null): Record<string, boolean> {
  if (!q) return {};
  const on = q === 'all' ? PLUGINS.map((p) => p.id as string) : q.split(',');
  return Object.fromEntries(PLUGINS.filter((p) => on.includes(p.id)).map((p) => [pluginKey(p.id), true]));
}

// ---- agentd ----

/** `GET /model/settings`; `demo=chatgpt` uses the subscription with the saved accounts. */
function models(demo: string | null): WireModelSettings {
  return demo === 'chatgpt' ? { ...MODELS, provider: 'chatgpt', chatgpt: CHATGPT } : MODELS;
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
};
const FIELDS: BlacklistField[] = ['bundle_ids', 'app_names', 'domains', 'title_patterns'];
const ALLOW_FIELDS: AllowField[] = ['bundle_ids', 'app_names', 'domains'];
const MODES: Array<WireBlacklist['mode']> = ['allow', 'deny'];

const SCOPES: WireScope[] = [
  {
    scope_id: '5c0be1f2a3d4e5f60718293a4b5c6d7e',
    revision: 1,
    roots: [{ path: '/Users/lin/Documents/周报' }],
    output: { path: '/Users/lin/Documents/Endfield 产物' },
    created_at: atS(9, 10),
    expires_at: atS(9, 10) + 86_400,
    revoked: false,
  },
];

// ---- today's events for the outbound and gate charts ----
// The diag mock answers `/summary/runs` and `/trace/decisions` first, so the preview reads these through demoInit.

/** Vision runs per hour, the first at 10:00 one the user asked for; 37 in all, the `/diag/state` screenshots.used. */
const SHOT_HR: Record<number, number> = { 9: 4, 10: 6, 11: 5, 12: 3, 13: 2, 14: 17 };
const SHOT_HR_SPARSE: Record<number, number> = { 14: 2 };
/** Released screenshots (budget.released), drawn as ✕. */
const SHOT_RELEASED: Array<[number, number]> = [[11, 40], [13, 52], [14, 26]];

const shotRun = (id: string, t: number, outcome: string, kind = 'observation_vision'): WireSummaryRun => ({
  run_id: id,
  kind,
  started_at: isoWithOffset(t),
  span_start: null,
  span_end: null,
  outcome,
  error: outcome === 'released' ? 'released' : null,
  attempt: 1,
  duration_ms: 1800,
  backend: 'anthropic',
  model: 'claude-haiku-5-5',
  episode_id: null,
  reasons: [],
});

/** `/summary/runs?kinds=observation_vision,user_vision` for today; the current hour stops at NOW. */
export function demoShotRuns(demo: string | null): WireSummaryRun[] {
  const hours = demo === 'sparse' ? SHOT_HR_SPARSE : SHOT_HR;
  const nowH = new Date(NOW).getHours();
  const nowM = new Date(NOW).getMinutes();
  const runs = Object.entries(hours).flatMap(([h, n]) =>
    Array.from({ length: n }, (_, i) =>
      shotRun(`ov-${h}-${i}`, at(+h, Math.floor((i * (+h === nowH ? nowM : 60)) / n)), 'committed', +h === 10 && i === 0 ? 'user_vision' : undefined),
    ),
  );
  const released = demo === 'sparse' ? [] : SHOT_RELEASED.map(([h, m], i) => shotRun(`ov-r${i}`, at(h, m), 'released'));
  return [...runs, ...released].sort((a, b) => b.started_at.localeCompare(a.started_at));
}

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
      return ok(keyOnly ? MODELS : { ...MODELS, provider: b.provider });
    },
  },
  { method: 'POST', path: '/model/test', handler: ({ query }) => ok(modelTest(runtime(query.get('demo')).backend)) },
  { method: 'POST', path: '/model/catalog', handler: () => ok(CATALOG) },
  {
    method: 'POST',
    path: '/model/chatgpt/start',
    handler: ({ body }) => {
      const id = obj(body).profile_id;
      if (id != null && !CHATGPT.profiles.some((p) => p.id === id)) return bad('unknown_profile');
      return ok({ ...MODELS.chatgpt, pending: true });
    },
  },
  { method: 'POST', path: '/model/chatgpt/cancel', handler: () => ok(MODELS.chatgpt) },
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
      const list = BLACKLIST[b.field as BlacklistField];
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
      const list = allow ? BLACKLIST.allow[b.field as AllowField] : BLACKLIST[b.field as BlacklistField];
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
