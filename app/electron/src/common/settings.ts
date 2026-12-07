// `settings.*` over config.json: the rows the web pages edit, by web id, with the items behind them. Reading and writing the file is
// the caller's.
import type { ShellPlatform } from './config.ts';
import { isObject } from './json.ts';
import { PLUGINS, type PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import { contextPolicy, revokedKinds } from './screen-context.ts';

/** A config.json value a setting stores. */
export type SettingValue = boolean | number | string;

const PLUGIN_LABELS: Readonly<Record<PluginId, string>> = {
  light_ai: 'AI 对话', voice: '语音', screen_awareness: '屏幕感知', screen_reading: '屏幕识读', daily_brief: '每日简报',
  coding_sessions: '智能体会话', personal_agent: '派发任务与定时任务', harness_bridge: '外部执行内核接入', computer_use: '电脑操作',
  external_access: '外部智能体接入', motion_generation: '动作生成', motion_capture: '视频动捕',
};

/** config.json's top-level scalars, and each entry of its `plugins` object as `plugins.<id>`. */
export function settingValues(raw: Record<string, unknown>): Record<string, SettingValue> {
  const values: Record<string, SettingValue> = Object.fromEntries(Object.entries(raw)
    .filter((e): e is [string, SettingValue] => ['boolean', 'number', 'string'].includes(typeof e[1])));
  const plugins = raw.plugins;
  if (isObject(plugins)) {
    for (const [id, on] of Object.entries(plugins)) if (typeof on === 'boolean') values[`plugins.${id}`] = on;
  }
  return values;
}

/** `object` with `values` written in: a `plugins.<id>` key into its `plugins` object. */
export function withSettings(object: Record<string, unknown>, values: Record<string, SettingValue>): Record<string, unknown> {
  const out = { ...object };
  for (const [key, value] of Object.entries(values)) {
    if (!key.startsWith('plugins.')) {
      out[key] = value;
      continue;
    }
    const plugins = isObject(out.plugins) ? out.plugins : {};
    out.plugins = { ...plugins, [key.slice('plugins.'.length)]: value };
  }
  return out;
}

type Restart = 'none' | 'backend' | 'avatar';
/** How the page reads a slider value: `percent` ×100 with %, `points` a whole percent as is with %. */
type SliderFormat = 'percent' | 'points' | 'days' | 'degrees';
type Control =
  | { kind: 'toggle'; value: boolean }
  | { kind: 'choice' | 'dropdown'; options: [string, string][]; value: string }
  | { kind: 'slider'; min: number; max: number; step: number; format: SliderFormat; value: number }
  | { kind: 'hotkey'; value: string }
  | { kind: 'text'; value: string };

export interface Item { key: string; label: string; control: Control; restart: Restart }

const toggle = (key: string, label: string, value: boolean, restart: Restart = 'none'): Item =>
  ({ key, label, control: { kind: 'toggle', value }, restart });
const choice = (key: string, label: string, options: [string, string][], value: string, restart: Restart = 'none'): Item =>
  ({ key, label, control: { kind: 'choice', options, value }, restart });
const dropdown = (key: string, label: string, options: [string, string][], value: string, restart: Restart = 'none'): Item =>
  ({ key, label, control: { kind: 'dropdown', options, value }, restart });
const slider = (key: string, label: string, min: number, max: number, step: number, format: Exclude<SliderFormat, 'days'>, value: number,
  restart: Restart = 'none'): Item => ({ key, label, control: { kind: 'slider', min, max, step, format, value }, restart });
const hotkey = (key: string, label: string, value: string): Item => ({ key, label, control: { kind: 'hotkey', value }, restart: 'none' });
const text = (key: string, label: string, value: string): Item => ({ key, label, control: { kind: 'text', value }, restart: 'backend' });

const NOTIFY: [string, string][] = [['sound', '卡片并提示音'], ['card', '仅显示卡片'], ['silent', '不提示']];

/** The items the web rows use (the first item of each key). */
const ITEMS: Item[] = [
  toggle('launch_at_login', '登录后自动启动', true),
  choice('stay_mode', '活动模式', [['stay', '原地停驻'], ['roam', '自由活动']], 'roam'),
  choice('framing', '展示方式', [['full', '全身'], ['bust', '半身']], 'full'),
  toggle('sit_on_windows', '允许坐在窗口顶部', true),
  toggle('desktop_window_depth', '窗口遮挡与探身', true),
  toggle('allow_window_push', '允许角色轻推窗口', false),
  toggle('lean_on_edges', '允许扶靠窗口边缘', true),
  toggle('look_at_cursor', '注视鼠标指针', true),
  toggle('drag_inertia', '拖动惯性', true),
  toggle('render_secondary_motion', '头发与衣物物理模拟', true, 'avatar'),
  toggle('speech_expressions', '语音同步表情', true, 'avatar'),
  toggle('touch_regions', '分区域触碰响应', true),
  toggle('head_pat', '头部抚摸互动', true),
  toggle('cheek_pinch', '脸颊捏持互动（按住脸颊拖动）', false),
  toggle('greet_on_resume', '唤醒或解锁时问候', true),
  toggle('state_affects_behavior', '角色状态影响行为表现', true),
  choice('viewport', '活动范围', [['window', '小窗口'], ['fullscreen', '全屏']], 'fullscreen', 'avatar'),
  choice('scene_mode', '场景模式', [['off', '关闭'], ['box', '舞台盒'], ['stage', '展示台']], 'off', 'avatar'),
  toggle('scene_parallax', '背景视差', true, 'avatar'),
  toggle('hide_on_screen_capture', '屏幕录制或共享时隐藏', true),
  toggle('switch_title', '切换角色时显示标题动画', true),
  dropdown('interaction_preset', '主动交互频率', [['quiet', '静默'], ['balanced', '均衡'], ['active', '高频']], 'balanced'),
  dropdown('render_quality', '画质总档', [['ultra', '极高'], ['high', '高'], ['medium', '中'], ['low', '低'], ['custom', '自定义']], 'high'),
  dropdown('render_aa', '画面增强', [['ssaa', '超采样 SSAA'], ['taa', '时域 TAA'], ['off', '关闭']], 'taa', 'avatar'),
  slider('render_sharpen', '锐化', 0, 1, 0.05, 'percent', 0, 'avatar'),
  dropdown('render_shadow', '自阴影精度', [['2048', '极高（2048）'], ['1024', '高（1024）'], ['512', '中（512）'], ['256', '低（256）']], '1024', 'avatar'),
  dropdown('render_fps', '帧率上限', [['120', '120 fps'], ['60', '60 fps'], ['45', '45 fps'], ['30', '30 fps']], '60'),
  dropdown('render_outline', '角色描边', [['original', '原作'], ['subtle', '柔和外轮廓'], ['contrast', '增强外轮廓']], 'original'),
  dropdown('render_ground_shadow', '地面阴影', [['off', '关闭'], ['contact', '接触阴影'], ['cast', '实时投影']], 'cast'),
  choice('render_weather', '环境天气', [['clear', '晴朗'], ['rain', '降雨'], ['snow', '降雪']], 'clear'),
  slider('render_weather_intensity', '强度', 0, 1, 0.05, 'percent', 0.6),
  dropdown('render_dof', '景深效果', [['off', '关闭'], ['closeup', '仅近景启用']], 'off'),
  slider('render_light_yaw', '主光源水平角度', -180, 180, 1, 'degrees', 0),
  slider('render_light_pitch', '主光源俯仰角度', -60, 60, 1, 'degrees', 0),
  slider('render_light_strength', '主光源强度', 0.25, 2, 0.05, 'percent', 1),
  dropdown('render_facing_mode', '伴随朝向', [['auto', '自动调整'], ['front', '面向用户'], ['side', '侧身 30°'], ['back', '背向（180°）']], 'auto'),
  slider('render_camera_yaw', '水平旋转', -180, 180, 0.5, 'degrees', 0),
  slider('render_camera_pitch', '俯仰角度', -20, 20, 0.5, 'degrees', 0),
  slider('render_camera_zoom', '镜头缩放', 1, 4, 0.05, 'percent', 1),
  // 半身's own camera, aimed at her face: its distance in metres, drawn as a share of 1 m, and its vertical field of view.
  slider('bust_camera_yaw', '水平旋转', -180, 180, 0.5, 'degrees', 0),
  slider('bust_camera_pitch', '俯仰角度', -30, 30, 0.5, 'degrees', 0),
  slider('bust_camera_distance', '镜头距离', 0.5, 3, 0.05, 'percent', 1),
  slider('bust_camera_fov', '视场角', 20, 60, 1, 'degrees', 35),
  toggle('render_camera_sway', '呼吸微动', false),
  choice('render_camera_auto_closeup', '自动近景切换', [['off', '关闭'], ['session', '总览任务进行时']], 'off'),
  choice('render_camera_track', '舞蹈播放', [['off', '原地'], ['stage', '全屏居中']], 'stage'),
  toggle('idle_low_fps', '空闲时降至 30 fps', false),
  toggle('battery_low_fps', '使用电池供电时降低帧率', true),
  hotkey('hotkey_toggle_avatar', '显示或隐藏角色', 'control+option+h'),
  hotkey('hotkey_click_through', '切换全局鼠标穿透', 'control+option+p'),
  hotkey('hotkey_quick_input', '打开快速输入', 'control+option+space'),
  hotkey('hotkey_radial_menu', '打开快捷轮盘', 'control+option+r'),
  hotkey('hotkey_selection', '读取当前选中文本', 'control+option+s'),
  toggle('desktop_presence', '状态图标', true),
  toggle('desktop_bubble', '对话气泡', true),
  slider('desktop_bubble_opacity', '气泡透明度', 0.6, 1, 0.05, 'percent', 0.9),
  toggle('desktop_hover_hints', '悬浮快捷键提示', true),
  hotkey('voice_hotkey', '按住语音输入', 'right_option'),
  toggle('mute', '静音（仅文字回复）', false),
  slider('voice_volume', '语音音量', 0, 1, 0.05, 'percent', 1),
  toggle('proactive_speech', '主动交互', true),
  text('proxy_url', '代理', ''),
  choice('voice_provider', '语音合成', [['gsv_cpp', 'GPT-SoVITS 接口 │ 应用内置'], ['gsv_api', 'GPT-SoVITS 接口'],
    ['openai_speech', 'OpenAI 兼容接口'], ['gsv_remote', '口型同步接口']], 'gsv_cpp', 'backend'),
  choice('gsv_variant', '合成档位', [['v5turbo', '快速 turbo'], ['v5dev', '细腻 dev']], 'v5turbo', 'backend'),
  dropdown('screen_context_level', '屏幕读取粒度', [['status', '仅应用状态'], ['focused', '焦点内容'], ['window', '窗口摘要']], 'focused'),
  toggle('share_page_text', '允许读取网页正文', false),
  toggle('share_window_text', '允许读取窗口文本', false),
  toggle('share_typed_text', '允许读取当前输入文本', false),
  toggle('share_actions', '记录操作时间线', false, 'none'),
  toggle('share_agent_sessions', '允许读取智能体会话', false),
  toggle('share_screenshots', '屏幕识读时附带截图', false),
  toggle('sense_input_counts', '记录键鼠交互频次', true),
  toggle('redact_sensitive', '发送前脱敏敏感信息', true),
  toggle('system_notifications', '使用系统通知', true),
  choice('notify_done', '完成', NOTIFY, 'card'),
  choice('notify_approval', '待批准', NOTIFY, 'sound'),
  choice('notify_error', '出错', NOTIFY, 'sound'),
  choice('notify_brief', '简短消息', NOTIFY, 'card'),
  choice('notify_reminder', '提醒', NOTIFY, 'sound'),
  choice('avatar_click', '点击角色', [['interact', '角色互动'], ['quick_input', '打开快速输入']], 'interact'),
  hotkey('hotkey_look', '触发屏幕识读', 'control+option+l'),
  choice('app_theme', '界面主题', [['system', '跟随系统'], ['light', '浅色'], ['dark', '深色']], 'system'),
  choice('window_background', '窗口背景', [['glass', '磨砂'], ['opaque', '不透明']], 'glass'),
  slider('window_glass_alpha', '磨砂强度', 35, 75, 1, 'points', 55),
  choice('reduce_motion', '减弱动态效果', [['system', '跟随系统'], ['on', '开启']], 'system'),
  slider('ui_zoom', '界面缩放', 90, 125, 1, 'points', 100),
  // config.json's `plugins` object, one `plugins.<id>` item each.
  ...PLUGINS.map((p) => toggle(`plugins.${p.id}`, PLUGIN_LABELS[p.id], p.default, 'backend')),
];

const REGISTRY_ROWS: [string, string, string][] = [
  ['mute', 'speak', 'mute'],
  ['voice_volume', 'speak', 'voice_volume'],
  ['proactive', 'speak', 'interaction_preset'],
  ['speakUp', 'speak', 'proactive_speech'],
  ['n_done', 'general', 'notify_done'],
  ['n_appr', 'general', 'notify_approval'], ['n_err', 'general', 'notify_error'], ['n_brief', 'general', 'notify_brief'],
  ['n_remind', 'general', 'notify_reminder'],
  ['sysnotify', 'general', 'system_notifications'], ['capHide', 'speak', 'hide_on_screen_capture'], ['switchTitle', 'speak', 'switch_title'],
  ['hk_ptt', 'keys', 'voice_hotkey'], ['hk_quick', 'keys', 'hotkey_quick_input'], ['hk_look', 'keys', 'hotkey_look'],
  ['hk_hide', 'keys', 'hotkey_toggle_avatar'], ['hk_pass', 'keys', 'hotkey_click_through'],
  ['hk_wheel', 'keys', 'hotkey_radial_menu'], ['hk_sel', 'keys', 'hotkey_selection'],
  ['wintext', 'privacy', 'share_window_text'],
  ['grain', 'privacy', 'screen_context_level'], ['web', 'privacy', 'share_page_text'], ['typing', 'privacy', 'share_typed_text'],
  ['actions', 'privacy', 'share_actions'],
  ['agent_sessions', 'privacy', 'share_agent_sessions'],
  ['shot', 'privacy', 'share_screenshots'], ['keys', 'privacy', 'sense_input_counts'],
  ['mask', 'privacy', 'redact_sensitive'],
  ['login', 'about', 'launch_at_login'],
  ['proxy', 'services', 'proxy_url'], ['voiceProvider', 'services', 'voice_provider'], ['gsvVariant', 'services', 'gsv_variant'],
  ['appTheme', 'display', 'app_theme'], ['winBg', 'display', 'window_background'], ['glassAlpha', 'display', 'window_glass_alpha'],
  ['reduceMotion', 'display', 'reduce_motion'], ['uiZoom', 'display', 'ui_zoom'],
  ['beh.stay', '@character', 'stay_mode'], ['beh.framing', '@character', 'framing'], ['beh.range', '@character', 'viewport'], ['rnd.fps', '@character', 'render_fps'],
  ['rnd.track', '@mmd', 'render_camera_track'],
  ...PLUGINS.map((p): [string, string, string] => [`plugins.${p.id}`, 'plugins', `plugins.${p.id}`]),
];

const CHARACTER_ROWS: [string, string][] = [
  ['beh.sit', 'sit_on_windows'], ['beh.lean', 'lean_on_edges'], ['beh.depth', 'desktop_window_depth'], ['beh.push', 'allow_window_push'], ['beh.mouse', 'look_at_cursor'],
  ['beh.touch', 'touch_regions'], ['beh.pat', 'head_pat'], ['beh.pinch', 'cheek_pinch'], ['beh.greet', 'greet_on_resume'],
  ['beh.inertia', 'drag_inertia'], ['beh.mood', 'state_affects_behavior'], ['beh.face', 'speech_expressions'], ['beh.watch', 'render_facing_mode'],
  ['beh.rail', 'desktop_presence'], ['beh.bubble', 'desktop_bubble'], ['beh.bubbleOpacity', 'desktop_bubble_opacity'],
  ['beh.hint', 'desktop_hover_hints'],
  ['rnd.yaw', 'render_camera_yaw'], ['rnd.pitch', 'render_camera_pitch'], ['rnd.aa', 'render_aa'],
  ['rnd.shadow', 'render_shadow'], ['rnd.idle', 'idle_low_fps'],
  ['rnd.batt', 'battery_low_fps'], ['rnd.outline', 'render_outline'], ['rnd.lightYaw', 'render_light_yaw'],
  ['rnd.lightPitch', 'render_light_pitch'], ['rnd.lightStrength', 'render_light_strength'],
  ['avatar_click', 'avatar_click'], ['beh.physics', 'render_secondary_motion'],
  ['rnd.ground', 'render_ground_shadow'],
  ['rnd.dof', 'render_dof'], ['rnd.weather', 'render_weather'], ['rnd.weatherLevel', 'render_weather_intensity'],
  ['scn.mode', 'scene_mode'], ['scn.parallax', 'scene_parallax'],
  ['rnd.zoom', 'render_camera_zoom'], ['rnd.sway', 'render_camera_sway'], ['rnd.closeup', 'render_camera_auto_closeup'],
  ['rnd.bustYaw', 'bust_camera_yaw'], ['rnd.bustPitch', 'bust_camera_pitch'], ['rnd.bustDistance', 'bust_camera_distance'],
  ['rnd.bustFov', 'bust_camera_fov'], ['rnd.quality', 'render_quality'], ['rnd.sharpen', 'render_sharpen'],
];

export interface Row { id: string; group: string; item: Item }

/** Schema order: the registry's native rows, then the character page's. */
export const ROWS: Row[] = [...REGISTRY_ROWS, ...CHARACTER_ROWS.map(([id, key]): [string, string, string] => [id, '@character', key])]
  .map(([id, group, key]) => ({ id, group, item: ITEMS.find((i) => i.key === key)! }));

/** Defaults that differ by platform: Windows talks on right Ctrl, as right Alt is AltGr on many layouts. */
const PLATFORM_DEFAULTS: Record<ShellPlatform, Record<string, SettingValue>> = { mac: {}, windows: { voice_hotkey: 'right_control' } };
const defaultOf = (item: Item, platform: ShellPlatform): SettingValue => PLATFORM_DEFAULTS[platform][item.key] ?? item.control.value;
export type QualityTier = 'ultra' | 'high' | 'medium' | 'low';
/** 画质总档: the 画面增强, 自阴影精度 and 锐化 each tier writes. The game keeps 锐化 at 0 on every tier; 高 is the rows' defaults.
 *  Only 极高 draws at 2× SSAA and only 低 turns 画面增强 off: on a Mac frame 1× changed 15% of her pixels, each shadow step
 *  about 3.5%. 低 keeps the 512 shadow: 256 holds the same memory and shows steps. */
const QUALITY_TIERS: Readonly<Record<QualityTier, Record<string, SettingValue>>> = {
  ultra: { render_aa: 'ssaa', render_shadow: '2048', render_sharpen: 0 },
  high: { render_aa: 'taa', render_shadow: '1024', render_sharpen: 0 },
  medium: { render_aa: 'taa', render_shadow: '512', render_sharpen: 0 },
  low: { render_aa: 'off', render_shadow: '512', render_sharpen: 0 },
};
const QUALITY_KEYS = Object.keys(QUALITY_TIERS.ultra);
const tierOf = (values: Record<string, SettingValue>): string =>
  Object.entries(QUALITY_TIERS).find(([, rows]) => QUALITY_KEYS.every((k) => rows[k] === values[k]))?.[0] ?? 'custom';

/** What a first launch knows of the machine: the CPU's model name and the GPUs' PCI ids. */
export interface Machine { cpu: string; gpus: { vendorId: number; deviceId: number }[] }

/** `app.getGPUInfo`'s devices with integer ids, read unsigned. */
export function gpuDevices(info: unknown): Machine['gpus'] {
  const devices = isObject(info) && Array.isArray(info.gpuDevice) ? info.gpuDevice : [];
  return devices.filter((d: unknown): d is Record<string, number> => isObject(d) && Number.isInteger(d.vendorId) && Number.isInteger(d.deviceId))
    .map((d) => ({ vendorId: d.vendorId! >>> 0, deviceId: d.deviceId! >>> 0 }));
}

/** The tier a machine starts at: Apple M1 中, a later Apple chip 高; on Windows 高 with a discrete GPU (NVIDIA; AMD Polaris
 *  to RDNA, 0x6600–0x7fff; Intel Arc A and B, 0x56xx and 0xe20x–0xe21x), else 中. 极高 is the user's to pick. */
export function machineQuality(platform: ShellPlatform, machine: Machine): QualityTier {
  if (platform === 'mac') return /^Apple M1\b/.test(machine.cpu) ? 'medium' : /^Apple M\d/.test(machine.cpu) ? 'high' : 'medium';
  const discrete = ({ vendorId: v, deviceId: d }: Machine['gpus'][number]) => v === 0x10de || (v === 0x1002 && d >= 0x6600 && d < 0x8000)
    || (v === 0x8086 && ((d & 0xff00) === 0x5600 || (d & 0xffe0) === 0xe200));
  return machine.gpus.some(discrete) ? 'high' : 'medium';
}

/** What a first launch writes: `tier` and its rows, or nothing once config.json holds 画质总档 or one of its rows. */
export function firstQuality(saved: Record<string, unknown>, tier: QualityTier): Record<string, SettingValue> {
  return ['render_quality', ...QUALITY_KEYS].some((k) => k in saved) ? {} : { render_quality: tier, ...QUALITY_TIERS[tier] };
}

/** What 窗口背景 says on a system that draws no window glass (Windows before 11 22H2). */
const NO_GLASS = '需要 Windows 11 22H2 或更高版本以启用磨砂效果';

export const rowById = (id: string) => ROWS.find((r) => r.id === id);
const rowByKey = (key: string) => ROWS.find((r) => r.item.key === key);
const isHotkey = (row: Row) => row.item.control.kind === 'hotkey';
/** Only push-to-talk may be right Option (or, on Windows, right Ctrl) alone. */
export const allowsRightOption = (row: Row) => row.id === 'hk_ptt';

export const DESTRUCTIVE_IDS: ReadonlySet<string> = new Set(['wintext', 'web', 'typing', 'agent_sessions']);
/** agentd's `POST /context/privacy/sync` revoke kind of each destructive id. */
export const REVOKE_KINDS: Readonly<Record<string, string>> = { wintext: 'window_text', web: 'page_text', typing: 'typed_text',
  agent_sessions: 'agent_sessions' };
/** config.json keys that start the app's processes: only the file may change them. */
const LAUNCH_KEYS: ReadonlySet<string> = new Set(['avatar_app', 'avatar_executable', 'python', 'agentd_dir', 'avatar_args', 'support_dir',
  'agentd_state_dir', 'character_catalog']);
/** The 外观 rows, which the shell puts on the main window at once. */
const APPEARANCE_KEYS = ['app_theme', 'window_background', 'window_glass_alpha', 'reduce_motion', 'ui_zoom'];

// MARK: hot keys

const HOTKEY_KEYS = new Set(['space', ...'abcdefghijklmnopqrstuvwxyz', ...'0123456789', ...Array.from({ length: 12 }, (_, i) => `f${i + 1}`)]);
const MODIFIER_CAPS: [string, string][] = [['⌃', 'control'], ['⌥', 'option'], ['⇧', 'shift'], ['⌘', 'command']];

/** Lower case, full modifier names in a fixed order, each once; null for a name it refuses. `right_control` is Windows's
 *  only: the macOS helper does not know it. */
export function canonicalHotkey(hotkey: string, platform: ShellPlatform = 'mac'): string | null {
  const lower = hotkey.toLowerCase();
  if (lower === 'right_option' || (lower === 'right_control' && platform === 'windows')) return lower;
  const parts = lower.split('+');
  const key = parts.at(-1)!;
  if (!HOTKEY_KEYS.has(key)) return null;
  const held = new Set<string>();
  for (const part of parts.slice(0, -1)) {
    const name = ({ control: 'control', ctrl: 'control', option: 'option', alt: 'option', shift: 'shift', command: 'command', cmd: 'command' } as Record<string, string>)[part];
    if (!name) return null;
    held.add(name);
  }
  return [...['control', 'option', 'shift', 'command'].filter((m) => held.has(m)), key].join('+');
}

/** The page's key caps (`⌃⌥H`, `右⌥`, `右⌃`) for a config.json name; null when `canonicalHotkey` refuses it. */
export function webHotkey(name: string, platform: ShellPlatform = 'mac'): string | null {
  const canonical = canonicalHotkey(name, platform);
  if (canonical === null) return null;
  if (canonical === 'right_option') return '右⌥';
  if (canonical === 'right_control') return '右⌃';
  const caps = canonical.split('+').map((p) => ({ control: '⌃', option: '⌥', command: '⌘', shift: '⇧', space: 'Space' } as Record<string, string>)[p] ?? p.toUpperCase());
  const mods = new Set(['⌃', '⌥', '⌘', '⇧']);
  return caps.filter((c) => mods.has(c)).join('') + caps.filter((c) => !mods.has(c)).join('');
}

const WINDOWS_CAPS: Readonly<Record<string, string>> = { '⌃': 'Ctrl', '⌥': 'Alt', '⇧': 'Shift', '⌘': 'Win' };

/** web/src/bridge/platformText.ts `hotkeyText`: `Ctrl+Alt+H`, `右Alt`, `带 Ctrl、Alt 或 Win 的`. */
const windowsCaps = (caps: string) => caps.replace(/[⌃⌥⇧⌘]/g, (cap, at: number) => WINDOWS_CAPS[cap] + (/^[^\s、，。）)]/.test(caps.slice(at + 1)) ? '+' : ''));

/** `desktop.onState`'s `hotkeys`: these rows' key caps by web id, in words on Windows; a name that is no hot key is left out. */
export function desktopHotkeys(saved: Record<string, unknown>, platform: ShellPlatform = 'mac'): Record<string, string> {
  const caps: Record<string, string> = {};
  for (const id of ['hk_ptt', 'hk_quick', 'hk_look', 'hk_hide', 'hk_pass', 'hk_wheel']) {
    const item = rowById(id)!.item, stored = saved[item.key];
    const web = webHotkey(typeof stored === 'string' ? stored : String(defaultOf(item, platform)), platform);
    if (web !== null) caps[id] = platform === 'windows' ? windowsCaps(web) : web;
  }
  return caps;
}

/** `desktop.onState`'s 对话气泡 and 气泡透明度 (0.6–1) from config.json. */
export function desktopBubble(saved: Record<string, unknown>): { showBubble: boolean; bubbleOpacity: number } {
  return { showBubble: saved.desktop_bubble !== false,
    bubbleOpacity: current(settingValues(saved), null).values.desktop_bubble_opacity as number };
}

/** The config.json name for the page's `combo`: modifiers (each once) and Space, a letter, a digit or F1–F12, with ⌃, ⌥ or
 *  ⌘ unless the key is a function key; `右⌥` alone, and on Windows `右⌃`, only with `rightOption`. */
export function hotkeyName(combo: string, rightOption: boolean, platform: ShellPlatform = 'mac'): string | null {
  if (combo === '右⌥') return rightOption ? 'right_option' : null;
  if (combo === '右⌃') return rightOption && platform === 'windows' ? 'right_control' : null;
  const held = new Set<string>();
  let rest = [...combo];
  for (let m = MODIFIER_CAPS.find(([cap]) => cap === rest[0]); m; m = MODIFIER_CAPS.find(([cap]) => cap === rest[0])) {
    if (held.has(m[1])) return null;
    held.add(m[1]);
    rest = rest.slice(1);
  }
  const key = rest.join('').toLowerCase();
  const fn = /^f([1-9]|1[0-2])$/.test(key);
  const single = rest.length === 1 && /^[a-z0-9]$/.test(key);
  if (key !== 'space' && !single && !fn) return null;
  if (!fn && !['control', 'option', 'command'].some((m) => held.has(m))) return null;
  return canonicalHotkey([...MODIFIER_CAPS.map(([, n]) => n).filter((n) => held.has(n)), key].join('+'));
}

const storedHotkey = (name: string, rightOption: boolean, platform: ShellPlatform) => {
  const web = webHotkey(name, platform);
  return web === null ? null : hotkeyName(web, rightOption, platform);
};

// MARK: rows

function accepts(item: Item, value: SettingValue): boolean {
  const c = item.control;
  switch (c.kind) {
    case 'toggle': return typeof value === 'boolean';
    case 'choice': case 'dropdown': return typeof value === 'string' && c.options.some(([k]) => k === value);
    case 'slider': return typeof value === 'number' && value >= c.min && value <= c.max;
    case 'text': return typeof value === 'string' && (item.key !== 'proxy_url' || validProxyUrl(value));
    default: return typeof value === 'string';
  }
}

const webValue = (row: Row, value: SettingValue, platform: ShellPlatform): SettingValue =>
  (isHotkey(row) && typeof value === 'string' ? webHotkey(value, platform) ?? value : value);

/** protocol.ts `SettingSchema[]`, plus `default` and `restart`; without `glass` (the system draws no window glass) 窗口背景
 *  defaults to 不透明. */
export function schema(platform: ShellPlatform = 'mac', glass = true): Record<string, unknown>[] {
  return ROWS.map((row) => {
    const c = row.item.control;
    const def = !glass && row.id === 'winBg' ? 'opaque' : defaultOf(row.item, platform);
    const entry: Record<string, unknown> = { id: row.id, group: row.group, label: row.item.label, default: webValue(row, def, platform) };
    if (c.kind === 'toggle') entry.kind = 'toggle';
    else if (c.kind === 'choice' || c.kind === 'dropdown') {
      entry.kind = 'select';
      entry.options = c.options.map(([value, label]) => ({ value, label }));
    } else if (c.kind === 'text') entry.kind = 'text';
    else if (c.kind === 'slider') Object.assign(entry, { kind: 'slider', min: c.min, max: c.max, step: c.step, format: c.format });
    else entry.kind = 'hotkey';
    entry.restart = row.item.restart;
    if (DESTRUCTIVE_IDS.has(row.id)) entry.destructive = true;
    return entry;
  });
}

export interface Current {
  values: Record<string, SettingValue>;
  /** Web ids of unusable stored hot keys, with what was stored. */
  broken: Record<string, string>;
  /** Web ids of stored hot keys the system refused, with their names. */
  unregistered: Record<string, string>;
  loginFromSystem: boolean;
}

/** Every row's value by config key: a stored value the row accepts, else its default; the login item's system state when
 *  there is one. An empty hot key is no hot key, and so is one in `refused` (the names that did not register, by config key). */
export function current(saved: Record<string, SettingValue>, login: boolean | null, platform: ShellPlatform = 'mac',
  refused: Record<string, string> = {}): Current {
  const values: Record<string, SettingValue> = {}, broken: Record<string, string> = {}, unregistered: Record<string, string> = {};
  for (const row of ROWS) {
    const key = row.item.key, fallback = defaultOf(row.item, platform);
    const stored: SettingValue | undefined = saved[key];
    if (isHotkey(row)) {
      const name = typeof stored === 'string' ? (stored === '' ? '' : storedHotkey(stored, allowsRightOption(row), platform)) : null;
      if (name !== null) {
        values[key] = name;
        // Saving the same name again then counts as a change, which registers it again.
        if (name !== '' && refused[key] === name) {
          values[key] = '';
          unregistered[row.id] = name;
        }
      } else {
        values[key] = fallback;
        if (stored !== undefined) broken[row.id] = String(stored);
      }
    } else {
      values[key] = stored !== undefined && accepts(row.item, stored) ? stored : fallback;
    }
  }
  // 画质总档 never saved, or a stored tier its rows no longer match, reads as the tier its rows match.
  if (saved.render_quality === undefined || !accepts(rowByKey('render_quality')!.item, saved.render_quality)
    || (values.render_quality !== 'custom' && tierOf(values) !== values.render_quality)) values.render_quality = tierOf(values);
  if (login !== null) values.launch_at_login = login;
  return { values, broken, unregistered, loginFromSystem: login !== null };
}

/** protocol.ts `SettingsSnapshot`; without `glass` 窗口背景 reads 不透明 with the reason. */
export function snapshot(saved: Record<string, SettingValue>, login: boolean | null, cameraBust: boolean,
  platform: ShellPlatform = 'mac', refused: Record<string, string> = {}, glass = true): Record<string, unknown> {
  const state = current(saved, login, platform, refused);
  const statuses: Record<string, string> = {};
  for (const [id, raw] of Object.entries(state.broken)) statuses[id] = `配置中的「${raw}」不是有效的快捷键格式，已按默认值显示`;
  const caps = (name: string) => (platform === 'windows' ? windowsCaps(webHotkey(name, platform) ?? name) : webHotkey(name) ?? name);
  for (const [id, name] of Object.entries(state.unregistered)) statuses[id] = `快捷键「${caps(name)}」未能注册，可能已被其他应用占用，请更换`;
  if (!state.loginFromSystem) statuses.login = '非正式打包实例不修改系统开机启动项';
  if (!cameraBust) statuses['beh.framing'] = '当前版本角色暂不支持半身固定模式';
  const values = Object.fromEntries(ROWS.map((row) => [row.id, webValue(row, state.values[row.item.key]!, platform)]));
  if (!glass) {
    values.winBg = 'opaque';
    statuses.winBg = NO_GLASS;
  }
  return { saved: values, statuses };
}

function describe(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'boolean' || typeof raw === 'number') return String(raw);
  return JSON.stringify(raw) ?? String(raw);
}

/** config.json `proxy_url`: empty for none, or `(http|https|socks5|socks5h)://host[:port]` with nothing after it but a slash; no user or password. */
export function validProxyUrl(v: string): boolean {
  if (v === '') return true;
  // eslint-disable-next-line no-control-regex
  if (/[?#@\\\s\u0000-\u001f\u007f-\u009f]/.test(v)) return false;
  const url = URL.parse(v);
  if (url === null || !['http:', 'https:', 'socks5:', 'socks5h:'].includes(url.protocol)) return false;
  return url.hostname !== '' && (url.pathname === '' || url.pathname === '/') && url.search === '' && url.hash === '';
}

/** A valid `proxy_url` as it is kept: `scheme://host[:port]` in lower case, without the default port or a slash. */
export function canonicalProxyUrl(v: string): string {
  if (v === '') return '';
  const u = new URL(v);
  return `${u.protocol}//${u.hostname.toLowerCase()}${u.port !== '' ? `:${u.port}` : ''}`;
}

/** A `services` `ssh_host` ssh would read as an option, or one with a space or control character. */
export const unsafeSshHost = (host: string) => /^-|[\s\p{Cc}]/u.test(host);

/** A refused save batch; `message` is the page's `error`. */
export class Rejection extends Error {}

/** `changes` by config key; refuses launch keys, ids outside the schema and values a row does not take. null is the row's
 *  default; "" clears a hot key. */
export function parseChanges(changes: Record<string, unknown>, log: (line: string) => void,
  platform: ShellPlatform = 'mac'): Record<string, SettingValue> {
  const ids = Object.keys(changes).sort();
  const launch = ids.find((id) => LAUNCH_KEYS.has(id));
  if (launch !== undefined) {
    log(`settings save refused launch key ${launch}`);
    throw new Rejection(`「${launch}」属于启动参数，须在配置文件中修改`);
  }
  const values: Record<string, SettingValue> = {};
  for (const id of ids) {
    const row = rowById(id);
    if (!row) throw new Rejection(`「${id}」不支持在此处修改`);
    values[row.item.key] = parseValue(changes[id], row, platform);
  }
  return values;
}

function parseValue(raw: unknown, row: Row, platform: ShellPlatform): SettingValue {
  const c = row.item.control;
  if (raw === null) return defaultOf(row.item, platform);
  if (typeof raw === 'boolean' || typeof raw === 'number' || typeof raw === 'string') {
    const value: SettingValue = raw;
    if (isHotkey(row)) {
      if (typeof value === 'string') {
        const name = value === '' ? '' : hotkeyName(value, allowsRightOption(row), platform);
        if (name !== null) return name;
      }
    } else if (accepts(row.item, value)) {
      return row.item.key === 'proxy_url' ? canonicalProxyUrl(value as string) : value;
    }
  }
  let allowed: string;
  if (c.kind === 'choice' || c.kind === 'dropdown') allowed = '可选值：' + c.options.map(([k, l]) => `${k}（${l}）`).join(' / ');
  else if (c.kind === 'hotkey') {
    allowed = '须使用包含 ⌃、⌥ 或 ⌘ 的组合键，或 F1–F12' + (allowsRightOption(row) ? (platform === 'windows' ? '，或右 ⌃、右 ⌥' : '，或右 ⌥') : '');
  }
  else if (c.kind === 'slider') allowed = `范围 ${c.min.toFixed(1)}…${c.max.toFixed(1)}`;
  else if (c.kind === 'text') allowed = '须以 http://、https://、socks5:// 或 socks5h:// 开头，仅包含主机与端口，不含凭据，或留空';
  else allowed = '可选值：true / false';
  const shown = c.kind === 'hotkey' && platform === 'windows' ? windowsCaps : (s: string) => s;
  throw new Rejection(`「${row.item.label}」不可设为 ${shown(describe(raw))}：${shown(allowed)}`);
}

/** The page's fixed ⌘K, which it reads as Ctrl+K on Windows. */
const PALETTE_HOTKEY: Readonly<Record<ShellPlatform, string>> = { mac: 'command+k', windows: 'control+k' };

/** protocol.ts `HotkeyCheck` of `combo` for row `id` against the other hot keys in `saved` and the page's fixed ⌘K. */
export function validateHotkey(id: string, combo: unknown, load: () => Record<string, SettingValue>, login: boolean | null,
  platform: ShellPlatform = 'mac', refused: Record<string, string> = {}):
  { ok: true } | { ok: false; conflictWith: string } | { error: 'invalid_hotkey' } {
  const row = rowById(id)!;
  const name = typeof combo === 'string' ? hotkeyName(combo, allowsRightOption(row), platform) : null;
  if (name === null) return { error: 'invalid_hotkey' };
  if (name === PALETTE_HOTKEY[platform]) return { ok: false, conflictWith: '命令面板' };
  const values = current(load(), login, platform, refused).values;
  if (values[row.item.key] !== name) {
    const other = ROWS.find((r) => isHotkey(r) && r.item.key !== row.item.key && values[r.item.key] === name);
    if (other) return { ok: false, conflictWith: other.item.label };
  }
  return { ok: true };
}

export const isHotkeyRow = (id: string) => {
  const row = rowById(id);
  return row !== undefined && isHotkey(row);
};

/** What a save does beyond config.json that this shell runs. */
export type SaveEffect =
  | { kind: 'revoke'; revoke: string; key: string }
  | { kind: 'loginItem'; on: boolean }
  /** `drag_inertia` or `look_at_cursor` changed; `id` is the action switch it sets. */
  | { kind: 'actionSwitch'; id: string; on: boolean }
  | { kind: 'stateAffectsBehavior'; on: boolean }
  | { kind: 'behaviorSwitches'; keys: string[] }
  /** The renderer takes these settings only at launch. */
  | { kind: 'restartAvatar' }
  /** `render_fps`, `battery_low_fps` or `idle_low_fps` changed. */
  | { kind: 'fps' }
  /** Each changed hot key with its new name, sorted by key; one moved onto another changed one's old key again after them. */
  | { kind: 'hotkeys'; saved: [string, string][] }
  /** The changed ones of LIVE_RENDER_KEYS in that order, then `framing`; only without `restartAvatar`. */
  | { kind: 'renderLive'; keys: string[] }
  /** The changed ones of AGENTD_LIVE_KEYS: agentd takes them all again (`PUT /settings/live`). */
  | { kind: 'agentdLive'; keys: string[] }
  /** `touch_regions`, `head_pat`, `cheek_pinch` or `greet_on_resume` changed. */
  | { kind: 'touch' }
  /** One of APPEARANCE_KEYS changed. */
  | { kind: 'appearance' }
  /** `render_weather` or `render_weather_intensity` changed. */
  | { kind: 'weather' };

/** What the running renderer takes in a `set_render`. */
/** The keys config.ts agentdLive sends to a running agentd. */
const AGENTD_LIVE_KEYS = ['mute', 'proactive_speech', 'interaction_preset', 'redact_sensitive', 'share_page_text', 'share_window_text',
  'share_typed_text', 'share_agent_sessions', 'share_screenshots', 'voice_volume'];
const LIVE_RENDER_KEYS = ['render_outline', 'render_light_yaw', 'render_light_pitch', 'render_light_strength',
  'render_camera_yaw', 'render_camera_pitch', 'render_facing_mode', 'render_ground_shadow',
  'render_camera_zoom', 'render_camera_sway', 'render_camera_track', 'render_dof', 'bust_camera_yaw', 'bust_camera_pitch',
  'bust_camera_distance', 'bust_camera_fov'];

export interface SavePlan {
  /** Changed values to write, as config.json keeps them; empty when nothing changed. */
  write: Record<string, SettingValue>;
  effects: SaveEffect[];
  restart: Restart;
  /** A refused batch's message. */
  error?: string;
}

/** Merges `changes` into the current values of `saved`. A broken stored hot key stays the old value, so saving the default
 *  writes over it. */
export function planSave(saved: Record<string, SettingValue>, login: boolean | null, changes: Record<string, SettingValue>,
  platform: ShellPlatform = 'mac', refused: Record<string, string> = {}): SavePlan {
  const state = current(saved, login, platform, refused);
  const old = { ...state.values };
  for (const row of ROWS) if (state.broken[row.id] !== undefined) old[row.item.key] = saved[row.item.key]!;
  const next = { ...old, ...changes };
  // A tier writes its rows; one of them changed alone makes 画质总档 自定义.
  const tier = typeof changes.render_quality === 'string' && Object.hasOwn(QUALITY_TIERS, changes.render_quality)
    ? QUALITY_TIERS[changes.render_quality as QualityTier] : null;
  if (tier) Object.assign(next, tier);
  else if (QUALITY_KEYS.some((k) => changes[k] !== undefined && changes[k] !== old[k])) next.render_quality = 'custom';
  const hotkeys = ROWS.filter(isHotkey);
  for (const row of hotkeys) {
    if (changes[row.item.key] === undefined) continue;
    const name = next[row.item.key];
    if (typeof name !== 'string' || name === '') continue;
    const other = name === PALETTE_HOTKEY[platform] ? '命令面板' : hotkeys.find((r) => r.item.key !== row.item.key && next[r.item.key] === name)?.item.label;
    if (other !== undefined) {
      const caps = webHotkey(name, platform) ?? name;
      return { write: {}, effects: [], restart: 'none', error: `${platform === 'windows' ? windowsCaps(caps) : caps} 已被「${other}」占用` };
    }
  }
  const changed = Object.keys(next).filter((k) => old[k] !== next[k]);
  if (changed.length === 0) return { write: {}, effects: [], restart: 'none' };
  const write: Record<string, SettingValue> = {};
  for (const key of changed) write[key] = next[key]!;
  const effects: SaveEffect[] = [];
  for (const [key, revoke] of [['share_page_text', 'page_text'], ['share_typed_text', 'typed_text'], ['share_agent_sessions', 'agent_sessions']]) {
    if (old[key!] === true && next[key!] === false) effects.push({ kind: 'revoke', revoke: revoke!, key: key! });
  }
  for (const revoke of revokedKinds(contextPolicy(old), contextPolicy(next))) {
    const key = revoke === 'screenshots' ? 'share_screenshots' : changed.includes('share_window_text') ? 'share_window_text' : 'screen_context_level';
    effects.push({ kind: 'revoke', revoke, key });
  }
  if (typeof old.launch_at_login === 'boolean' && typeof next.launch_at_login === 'boolean' && old.launch_at_login !== next.launch_at_login) {
    effects.push({ kind: 'loginItem', on: next.launch_at_login });
  }
  for (const [key, id] of [['drag_inertia', 'drag_sway'], ['look_at_cursor', 'look_cursor']]) {
    if (changed.includes(key!) && typeof next[key!] === 'boolean') effects.push({ kind: 'actionSwitch', id: id!, on: next[key!] as boolean });
  }
  if (changed.includes('state_affects_behavior') && typeof next.state_affects_behavior === 'boolean') {
    effects.push({ kind: 'stateAffectsBehavior', on: next.state_affects_behavior });
  }
  const behavior = ['stay_mode', 'framing', 'sit_on_windows', 'lean_on_edges', 'allow_window_push', 'reduce_motion'].filter((k) => changed.includes(k));
  if (behavior.length > 0) effects.push({ kind: 'behaviorSwitches', keys: behavior });
  if (['render_fps', 'battery_low_fps', 'idle_low_fps'].some((k) => changed.includes(k))) effects.push({ kind: 'fps' });
  const hotkeysChanged = hotkeys.map((r) => r.item.key).filter((k) => changed.includes(k) && typeof next[k] === 'string').sort();
  if (hotkeysChanged.length > 0) {
    const retries = hotkeysChanged.filter((k) => {
      const key = canonicalHotkey(next[k] as string, platform);
      return key !== null && hotkeysChanged.some((o) => o !== k && typeof old[o] === 'string' && canonicalHotkey(old[o] as string, platform) === key);
    });
    effects.push({ kind: 'hotkeys', saved: [...hotkeysChanged, ...retries].map((k) => [k, next[k] as string]) });
  }
  const restartAvatar = changed.some((k) => rowByKey(k)?.item.restart === 'avatar')
    || (platform === 'windows' && changed.includes('hide_on_screen_capture'));
  if (restartAvatar) effects.push({ kind: 'restartAvatar' });
  const live = LIVE_RENDER_KEYS.filter((k) => changed.includes(k));
  // 半身 frames her from the waist up.
  if (changed.includes('framing')) live.push('framing');
  if (live.length > 0 && !restartAvatar) effects.push({ kind: 'renderLive', keys: live });
  const agentdLive = AGENTD_LIVE_KEYS.filter((k) => changed.includes(k));
  if (agentdLive.length > 0) effects.push({ kind: 'agentdLive', keys: agentdLive });
  if (['touch_regions', 'head_pat', 'cheek_pinch', 'greet_on_resume'].some((k) => changed.includes(k))) effects.push({ kind: 'touch' });
  if (APPEARANCE_KEYS.some((k) => changed.includes(k))) effects.push({ kind: 'appearance' });
  if (['render_weather', 'render_weather_intensity'].some((k) => changed.includes(k))) effects.push({ kind: 'weather' });
  const backend = changed.some((k) => rowByKey(k)?.item.restart === 'backend');
  return { write, effects, restart: backend ? 'backend' : restartAvatar ? 'avatar' : 'none' };
}

/** `PUT /behavior/switches`'s body from config.json; dockOpen, her hover buttons are open: she starts no free walk;
 *  reducedMotion, the system asks for less motion. */
export function behaviorSwitches(raw: Record<string, unknown>, dockOpen: boolean, reducedMotion = false): Record<string, boolean> {
  const values = current(settingValues(raw), null).values, bust = values.framing === 'bust';
  const body: Record<string, boolean> = {
    stay_in_place: values.stay_mode === 'stay' || bust,
    sit_window_top: values.sit_on_windows as boolean,
    hold_window_edge: values.lean_on_edges as boolean,
  };
  if (bust) body.bust_framing = true;
  if (dockOpen) body.hold_free_walks = true;
  if (values.reduce_motion === 'on' || reducedMotion) body.reduce_motion = true;
  if (values.allow_window_push === true) body.window_push = true;
  return body;
}

/** notApplied: the web ids of the config keys whose effect failed, in schema order. */
export const idsOfKeys = (keys: string[]) => ROWS.filter((r) => keys.includes(r.item.key)).map((r) => r.id);
