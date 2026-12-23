// `settings.*` over config.json: the rows the web pages edit, by web id, with the items behind them. Reading and writing the file is
// the caller's.
import { isObject, oneOf } from './json.ts';
import { itemKey, optionKey } from '../../../../protocol/i18n/settings-keys.mts';
import { PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { QUALITY_ROWS, QUALITY_TIERS, qualityPreset, type QualityTier } from '../../../../protocol/settings/quality.mts';
import { SETTINGS } from '../../../../protocol/settings/settings.generated.mts';
import { UNSURE } from './push-to-talk.ts';
import { contextPolicy, revokedKinds } from './screen-context.ts';
import { i18n, tKey } from './i18n.ts';
import type { ShellPlatform } from '../../../../protocol/ui-bridge/shell.mts';

/** A config.json value a setting stores. */
export type SettingValue = boolean | number | string;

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
  | { kind: 'choice' | 'dropdown'; options: string[]; value: string }
  | { kind: 'slider'; min: number; max: number; step: number; format: SliderFormat; value: number }
  | { kind: 'hotkey'; value: string }
  | { kind: 'text'; value: string };

export interface Item { key: string; control: Control; restart: Restart }

const toggle = (key: string, value: boolean, restart: Restart = 'none'): Item => ({ key, control: { kind: 'toggle', value }, restart });

/** A protocol/settings/settings.json entry as an Item, its default the control's value. */
function tableItem(s: typeof SETTINGS[number]): Item {
  const { key, restart } = s;
  switch (s.kind) {
    case 'toggle': return { key, control: { kind: 'toggle', value: s.default }, restart };
    case 'hotkey': return { key, control: { kind: 'hotkey', value: s.default }, restart };
    case 'text': return { key, control: { kind: 'text', value: s.default }, restart };
    case 'choice': case 'dropdown': return { key, control: { kind: s.kind, options: [...s.options], value: s.default }, restart };
    case 'slider': return { key, control: { kind: 'slider', min: s.min, max: s.max, step: s.step, format: s.format, value: s.default }, restart };
  }
}

/** A row's name in the display language. */
export function itemLabel(key: string): string {
  return tKey(itemKey(key));
}

/** An option's name in the display language. */
export function optionLabel(key: string, value: string): string {
  return tKey(optionKey(key, value));
}

/** The items the web rows use (the first item of each key). */
const ITEMS: Item[] = [
  ...SETTINGS.map(tableItem),
  // config.json's `plugins` object, one `plugins.<id>` item each.
  ...PLUGINS.map((p) => toggle(`plugins.${p.id}`, p.default, 'backend')),
];

const REGISTRY_ROWS: [string, string, string][] = [
  ['mute', 'speak', 'mute'],
  ['voice_volume', 'speak', 'voice_volume'],
  ['micDevice', 'speak', 'mic_device'],
  ['proactive', 'speak', 'interaction_preset'],
  ['speakUp', 'speak', 'proactive_speech'],
  ['n_done', 'general', 'notify_done'],
  ['n_appr', 'general', 'notify_approval'], ['n_err', 'general', 'notify_error'], ['n_brief', 'general', 'notify_brief'],
  ['n_remind', 'general', 'notify_reminder'],
  ['sysnotify', 'general', 'system_notifications'], ['capHide', 'speak', 'hide_on_screen_capture'], ['switchTitle', 'speak', 'switch_title'],
  ['hk_ptt', 'keys', 'voice_hotkey'], ['hk_talk', 'keys', 'hotkey_talk'], ['hk_quick', 'keys', 'hotkey_quick_input'],
  ['hk_look', 'keys', 'hotkey_look'],
  ['hk_hide', 'keys', 'hotkey_toggle_avatar'], ['hk_pass', 'keys', 'hotkey_click_through'],
  ['hk_wheel', 'keys', 'hotkey_radial_menu'], ['hk_sel', 'keys', 'hotkey_selection'],
  ['wintext', 'privacy', 'share_window_text'],
  ['grain', 'privacy', 'screen_context_level'], ['web', 'privacy', 'share_page_text'], ['typing', 'privacy', 'share_typed_text'],
  ['actions', 'privacy', 'share_actions'],
  ['agent_sessions', 'privacy', 'share_agent_sessions'],
  ['shot', 'privacy', 'share_screenshots'], ['bgshot', 'privacy', 'share_background_screenshots'], ['keys', 'privacy', 'sense_input_counts'],
  ['mask', 'privacy', 'redact_sensitive'],
  ['login', 'about', 'launch_at_login'],
  ['update', 'about', 'auto_update_check'], ['updateChannel', 'about', 'update_channel'],
  ['liveAppearance', 'services', 'live_appearance'],
  ['liveModel', 'services', 'live_provider'], ['liveScope', 'services', 'live_scope'],
  ['voiceProvider', 'services', 'voice_provider'], ['gsvVariant', 'services', 'gsv_variant'],
  ['voiceModelSource', 'services', 'voice_model_source'], ['voiceInlineSounds', 'services', 'voice_inline_sounds'],
  ['appTheme', 'display', 'app_theme'], ['winBg', 'display', 'window_background'], ['glassAlpha', 'display', 'window_glass_alpha'],
  ['reduceMotion', 'display', 'reduce_motion'], ['uiZoom', 'display', 'ui_zoom'], ['uiLang', 'general', 'ui_language'],
  ['beh.stay', '@character', 'stay_mode'], ['beh.framing', '@character', 'framing'], ['rnd.fps', '@character', 'render_fps'],
  ['rnd.track', '@mmd', 'render_camera_track'],
  ...PLUGINS.map((p): [string, string, string] => [`plugins.${p.id}`, 'plugins', `plugins.${p.id}`]),
];

const CHARACTER_ROWS: [string, string][] = [
  ['beh.sit', 'sit_on_windows'], ['beh.lean', 'lean_on_edges'], ['beh.push', 'allow_window_push'], ['beh.mouse', 'look_at_cursor'],
  ['beh.touch', 'touch_regions'], ['beh.pat', 'head_pat'], ['beh.pinch', 'cheek_pinch'], ['beh.greet', 'greet_on_resume'],
  ['beh.inertia', 'drag_inertia'], ['beh.mood', 'state_affects_behavior'], ['beh.face', 'speech_expressions'], ['beh.watch', 'render_facing_mode'],
  ['beh.rail', 'desktop_presence'], ['beh.bubble', 'desktop_bubble'], ['beh.bubbleOpacity', 'desktop_bubble_opacity'],
  ['beh.hint', 'desktop_hover_hints'],
  ['rnd.yaw', 'render_camera_yaw'], ['rnd.pitch', 'render_camera_pitch'], ...Object.entries(QUALITY_ROWS) as [string, string][],
  ['rnd.texture', 'render_texture_filter'],
  ['rnd.batt', 'battery_low_fps'], ['rnd.outline', 'render_outline'], ['rnd.lightYaw', 'render_light_yaw'],
  ['rnd.lightPitch', 'render_light_pitch'], ['rnd.lightStrength', 'render_light_strength'],
  ['avatar_click', 'avatar_click'], ['beh.physics', 'render_secondary_motion'], ['beh.importedPhysics', 'render_imported_physics'],
  ['beh.steps', 'step_sounds'], ['beh.stepsVolume', 'step_sounds_volume'], ['beh.stepsGround', 'step_sounds_ground'],
  ['beh.clothLightness', 'render_cloth_lightness'],
  ['rnd.dof', 'render_dof'], ['rnd.weather', 'render_weather'], ['rnd.weatherLevel', 'render_weather_intensity'],
  ['rnd.zoom', 'render_camera_zoom'], ['rnd.sway', 'render_camera_sway'], ['rnd.closeup', 'render_camera_auto_closeup'],
  ['rnd.bustYaw', 'bust_camera_yaw'], ['rnd.bustPitch', 'bust_camera_pitch'], ['rnd.bustDistance', 'bust_camera_distance'],
  ['rnd.bustFov', 'bust_camera_fov'], ['rnd.bustHead', 'bust_head'], ['rnd.bustSize', 'bust_size'],
  ['rnd.bustRise', 'bust_rise'], ['rnd.bustCover', 'bust_cover_taskbar'], ['rnd.bustEdge', 'bust_edge'], ['rnd.quality', 'render_quality'],
];

export interface Row { id: string; group: string; item: Item }

/** Schema order: the registry's native rows, then the character page's. */
export const ROWS: Row[] = [...REGISTRY_ROWS, ...CHARACTER_ROWS.map(([id, key]): [string, string, string] => [id, '@character', key])]
  .map(([id, group, key]) => ({ id, group, item: ITEMS.find((i) => i.key === key)! }));

/** Defaults that differ by platform: Windows talks on right Ctrl, as right Alt is AltGr on many layouts. */
const PLATFORM_DEFAULTS: Record<ShellPlatform, Record<string, SettingValue>> = { mac: {}, windows: { voice_hotkey: 'right_control' } };
const defaultOf = (item: Item, platform: ShellPlatform): SettingValue => PLATFORM_DEFAULTS[platform][item.key] ?? item.control.value;
/** Rows named after a macOS part (the Dock) whose Windows title is settingsItems `itemsWindows.<key>`. */
const WINDOWS_TITLES: ReadonlySet<string> = new Set(['bust_cover_taskbar']);
const QUALITY_KEYS = Object.values(QUALITY_ROWS);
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

/** The tier a machine starts at: base M1 低, larger M1 中, a later Apple chip 高; on Windows 高 with a discrete GPU (NVIDIA; AMD Polaris
 *  to RDNA, 0x6600–0x7fff; Intel Arc A and B, 0x56xx and 0xe20x–0xe21x), else 中. 极高 is the user's to pick. */
export function machineQuality(platform: ShellPlatform, machine: Machine): QualityTier {
  if (platform === 'mac') return machine.cpu.trim() === 'Apple M1' ? 'low' : /^Apple M1\b/.test(machine.cpu) ? 'medium' : /^Apple M\d/.test(machine.cpu) ? 'high' : 'medium';
  const discrete = ({ vendorId: v, deviceId: d }: Machine['gpus'][number]) => v === 0x10de || (v === 0x1002 && d >= 0x6600 && d < 0x8000)
    || (v === 0x8086 && ((d & 0xff00) === 0x5600 || (d & 0xffe0) === 0xe200));
  return machine.gpus.some(discrete) ? 'high' : 'medium';
}

/** What a first launch writes: `tier` and its rows, or nothing once config.json holds 画质总档 or one of its rows. */
export function firstQuality(saved: Record<string, unknown>, tier: QualityTier): Record<string, SettingValue> {
  return ['render_quality', ...QUALITY_KEYS].some((k) => k in saved) ? {} : { render_quality: tier, ...QUALITY_TIERS[tier] };
}

/** Whether config.json has never held 语音 (`plugins.voice`), which a first launch then sets by the machine. */
export const voiceUnset = (saved: Record<string, unknown>): boolean => !(isObject(saved.plugins) && Object.hasOwn(saved.plugins, 'voice'));

/** What a first launch writes for 语音 from agentd's `voice_slow`: off where her voice would be slow, else on; nothing once
 *  config.json holds it or while `slow` is unknown. */
export function firstVoice(saved: Record<string, unknown>, slow: unknown): Record<string, SettingValue> {
  return voiceUnset(saved) && typeof slow === 'boolean' ? { 'plugins.voice': !slow } : {};
}

export const rowById = (id: string) => ROWS.find((r) => r.id === id);
const rowByKey = (key: string) => ROWS.find((r) => r.item.key === key);
const isHotkey = (row: Row) => row.item.control.kind === 'hotkey';
/** Only push-to-talk may be right Option (or, on Windows, right Ctrl) alone. */
export const allowsRightOption = (row: Row) => row.id === 'hk_ptt';

/** agentd's `POST /context/privacy/sync` revoke kind of each destructive id. */
export const REVOKE_KINDS: Readonly<Record<string, string>> = { wintext: 'window_text', web: 'page_text', typing: 'typed_text',
  agent_sessions: 'agent_sessions', shot: 'screenshots', bgshot: 'background_screenshots' };
const DESTRUCTIVE_IDS: ReadonlySet<string> = new Set(Object.keys(REVOKE_KINDS));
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
export function canonicalHotkey(hotkey: string, platform: ShellPlatform): string | null {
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
export function webHotkey(name: string, platform: ShellPlatform): string | null {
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

/** A config.json name as the page shows it: key caps, in words on Windows; the name itself when it is no hot key. */
export const hotkeyCaps = (name: string, platform: ShellPlatform): string =>
  (platform === 'windows' ? windowsCaps(webHotkey(name, platform) ?? name) : webHotkey(name, platform) ?? name);

/** `desktop.onState`'s `hotkeys`: these rows' key caps by web id, in words on Windows; a name that is no hot key is left out. */
export function desktopHotkeys(saved: Record<string, unknown>, platform: ShellPlatform): Record<string, string> {
  const caps: Record<string, string> = {};
  for (const id of ['hk_ptt', 'hk_quick', 'hk_look', 'hk_hide', 'hk_pass', 'hk_wheel']) {
    const item = rowById(id)!.item, stored = saved[item.key];
    const web = webHotkey(typeof stored === 'string' ? stored : String(defaultOf(item, platform)), platform);
    if (web !== null) caps[id] = platform === 'windows' ? windowsCaps(web) : web;
  }
  return caps;
}

/** `desktop.onState`'s 对话气泡 and 气泡透明度 (0.6–1) from config.json. */
export function desktopBubble(saved: Record<string, unknown>, platform: ShellPlatform): { showBubble: boolean; bubbleOpacity: number } {
  return { showBubble: saved.desktop_bubble !== false,
    bubbleOpacity: current(settingValues(saved), null, platform).values.desktop_bubble_opacity as number };
}

/** The config.json name for the page's `combo`: modifiers (each once) and Space, a letter, a digit or F1–F12, with ⌃, ⌥ or
 *  ⌘ unless the key is a function key; `右⌥` alone, and on Windows `右⌃`, only with `rightOption`. */
function hotkeyName(combo: string, rightOption: boolean, platform: ShellPlatform): string | null {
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
  // The Windows helper refuses the Win key: the system keeps it.
  if (platform === 'windows' && held.has('command')) return null;
  return canonicalHotkey([...MODIFIER_CAPS.map(([, n]) => n).filter((n) => held.has(n)), key].join('+'), platform);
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
    case 'choice': case 'dropdown': return typeof value === 'string' && c.options.includes(value);
    case 'slider': return typeof value === 'number' && value >= c.min && value <= c.max;
    default: return typeof value === 'string';
  }
}

const webValue = (row: Row, value: SettingValue, platform: ShellPlatform): SettingValue =>
  (isHotkey(row) && typeof value === 'string' ? webHotkey(value, platform) ?? value : value);

/** protocol.ts `SettingSchema[]`, plus `default` and `restart`; without `glass` (the system draws no window glass) 窗口背景
 *  defaults to 不透明. */
export function schema(platform: ShellPlatform, glass = true): Record<string, unknown>[] {
  return ROWS.map((row) => {
    const c = row.item.control;
    const def = !glass && row.id === 'winBg' ? 'opaque' : defaultOf(row.item, platform);
    const label = platform === 'windows' && WINDOWS_TITLES.has(row.item.key) ? tKey(`settingsItems:itemsWindows.${row.item.key}`) : itemLabel(row.item.key);
    const entry: Record<string, unknown> = { id: row.id, group: row.group, label, default: webValue(row, def, platform) };
    if (c.kind === 'toggle') entry.kind = 'toggle';
    else if (c.kind === 'choice' || c.kind === 'dropdown') {
      entry.kind = 'select';
      entry.options = c.options.map((value) => ({ value, label: optionLabel(row.item.key, value) }));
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
  /** Web ids of stored hot keys still held after the system refused a name saved over them, with that name. */
  kept: Record<string, string>;
  loginFromSystem: boolean;
}

/** Every row's value by config key: a stored value the row accepts, else its default; the login item's system state when
 *  there is one; 更新渠道 never saved, `packed`, the channel the build was packed with. An empty hot key is no hot key, and so
 *  is one in `refused` (the names that did not register, by config key), stored or the default. */
export function current(saved: Record<string, SettingValue>, login: boolean | null, platform: ShellPlatform,
  refused: Record<string, string> = {}, packed: 'stable' | 'beta' = 'stable'): Current {
  const values: Record<string, SettingValue> = {}, broken: Record<string, string> = {}, unregistered: Record<string, string> = {};
  const kept: Record<string, string> = {};
  for (const row of ROWS) {
    const key = row.item.key, fallback = defaultOf(row.item, platform);
    const stored: SettingValue | undefined = saved[key];
    if (isHotkey(row)) {
      const name = typeof stored === 'string' ? (stored === '' ? '' : storedHotkey(stored, allowsRightOption(row), platform)) : null;
      values[key] = name ?? fallback;
      if (name === null && stored !== undefined) {
        broken[row.id] = String(stored);
      } else if (values[key] !== '' && refused[key] === values[key]) {
        // Saving the same name again then counts as a change, which registers it again.
        unregistered[row.id] = refused[key];
        values[key] = '';
      } else if (values[key] !== '' && refused[key] !== undefined) {
        kept[row.id] = refused[key];
      }
    } else {
      values[key] = stored !== undefined && accepts(row.item, stored) ? stored : fallback;
    }
  }
  // 画质总档 never saved, or a stored tier its rows no longer match, reads as the tier its rows match.
  if (saved.render_quality === undefined || !accepts(rowByKey('render_quality')!.item, saved.render_quality)
    || (values.render_quality !== 'custom' && tierOf(values) !== values.render_quality)) values.render_quality = tierOf(values);
  if (login !== null) values.launch_at_login = login;
  if (saved.update_channel === undefined) values.update_channel = packed;
  return { values, broken, unregistered, kept, loginFromSystem: login !== null };
}

/** protocol.ts `SettingsSnapshot`; without `glass` 窗口背景 reads 不透明 with the reason. `refusedCodes` has the helper's error
 *  code for names in `refused`, by config key: a `permission_denied` row says so and gets `statusActions`, errors.json action
 *  ids, which the snapshot holds only when some row has one. */
export function snapshot(saved: Record<string, SettingValue>, login: boolean | null, cameraBust: boolean,
  platform: ShellPlatform, refused: Record<string, string> = {}, glass = true, packed: 'stable' | 'beta' = 'stable',
  refusedCodes: Record<string, string> = {}): Record<string, unknown> {
  const state = current(saved, login, platform, refused, packed);
  const statuses: Record<string, string> = {}, statusActions: Record<string, string[]> = {};
  for (const [id, raw] of Object.entries(state.broken)) statuses[id] = i18n.t('settingsItems:messages.brokenHotkey', { raw });
  const caps = (name: string) => hotkeyCaps(name, platform);
  const ungranted = (id: string, name: string) => {
    if (refusedCodes[rowById(id)!.item.key] !== 'permission_denied') return false;
    statuses[id] = i18n.t('settingsItems:messages.hotkeyNeedsPermission', { keys: caps(name) });
    statusActions[id] = ['open_permissions'];
    return true;
  };
  for (const [id, name] of Object.entries(state.unregistered)) {
    if (ungranted(id, name)) continue;
    statuses[id] = i18n.t(oneOf(UNSURE, refusedCodes[rowById(id)!.item.key] ?? '') ?'appCommon:hotkey.pending' : 'settingsItems:messages.unregisteredHotkey', { keys: caps(name) });
  }
  for (const [id, name] of Object.entries(state.kept)) {
    if (ungranted(id, name)) continue;
    statuses[id] = i18n.t('settingsItems:messages.unregisteredHotkeyKept', { keys: caps(name), kept: caps(String(state.values[rowById(id)!.item.key])) });
  }
  if (!state.loginFromSystem) statuses.login = i18n.t('settingsItems:messages.loginDev');
  if (!cameraBust) statuses['beh.framing'] = i18n.t('settingsItems:messages.noBust');
  const values = Object.fromEntries(ROWS.map((row) => [row.id, webValue(row, state.values[row.item.key]!, platform)]));
  if (!glass) {
    values.winBg = 'opaque';
    statuses.winBg = i18n.t('settingsItems:messages.noGlass');
  }
  return { saved: values, statuses, ...(Object.keys(statusActions).length > 0 && { statusActions }) };
}

function describe(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'boolean' || typeof raw === 'number') return String(raw);
  return JSON.stringify(raw) ?? String(raw);
}

/** A `services` `ssh_host` ssh would read as an option, or one with a space or control character. */
export const unsafeSshHost = (host: string) => /^-|[\s\p{Cc}]/u.test(host);

/** A refused save batch; `message` is the page's `error`. */
export class Rejection extends Error {}

/** `changes` by config key; refuses launch keys, ids outside the schema and values a row does not take. null is the row's
 *  default; "" clears a hot key. */
export function parseChanges(changes: Record<string, unknown>, log: (line: string) => void,
  platform: ShellPlatform): Record<string, SettingValue> {
  const ids = Object.keys(changes).sort();
  const launch = ids.find((id) => LAUNCH_KEYS.has(id));
  if (launch !== undefined) {
    log(`settings save refused launch key ${launch}`);
    throw new Rejection(i18n.t('settingsItems:messages.launchKey', { key: launch }));
  }
  const values: Record<string, SettingValue> = {};
  for (const id of ids) {
    const row = rowById(id);
    if (!row) throw new Rejection(i18n.t('settingsItems:messages.notHere', { id }));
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
      return value;
    }
  }
  const key = row.item.key;
  let allowed: string;
  if (c.kind === 'choice' || c.kind === 'dropdown') {
    allowed = i18n.t('settingsItems:messages.choices', { list: c.options.map((value) => i18n.t('settingsItems:messages.choice', { value, label: optionLabel(key, value) })).join(' / ') });
  } else if (c.kind === 'hotkey') {
    allowed = allowsRightOption(row) ? (platform === 'windows' ? i18n.t('settingsItems:messages.hotkeyRuleRightBoth')
      : i18n.t('settingsItems:messages.hotkeyRuleRightOption')) : i18n.t('settingsItems:messages.hotkeyRule');
  }
  else if (c.kind === 'slider') allowed = i18n.t('settingsItems:messages.range', { min: c.min.toFixed(1), max: c.max.toFixed(1) });
  else if (c.kind === 'text') allowed = i18n.t('appCommon:config.textRule');
  else allowed = i18n.t('settingsItems:messages.boolRule');
  const shown = c.kind === 'hotkey' && platform === 'windows' ? windowsCaps : (s: string) => s;
  throw new Rejection(i18n.t('settingsItems:messages.cannotSet', { label: itemLabel(key), value: shown(describe(raw)), allowed: shown(allowed) }));
}

/** The main window's fixed keys after ⌘ (web Keys.tsx `FIXED_KEYS` that a hot key can be), with what each does there. */
const MAIN_WINDOW_KEYS: readonly [key: string, label: () => string][] = [
  ['k', () => i18n.t('settingsItems:messages.palette')], ['0', () => i18n.t('menus:app.home')], ['1', () => i18n.t('menus:app.overview')],
  ['2', () => i18n.t('menus:app.chat')], ['3', () => i18n.t('menus:app.memory')], ['4', () => i18n.t('menus:app.character')],
  ['5', () => i18n.t('menus:app.tasks')], ['6', () => i18n.t('menus:app.features')], ['n', () => i18n.t('menus:app.tasks')],
  ['f', () => i18n.t('settingsItems:messages.palette')],
];

/** What the main window's fixed key `name` does there, ⌘ read as Ctrl on Windows as the page does; undefined for any other. */
function mainWindowKey(name: string, platform: ShellPlatform): string | undefined {
  const modifier = platform === 'windows' ? 'control+' : 'command+';
  return MAIN_WINDOW_KEYS.find(([key]) => name === modifier + key)?.[1]();
}

/** protocol.ts `HotkeyCheck` of `combo` for row `id` against the other hot keys in `saved` and the main window's fixed keys. */
export function validateHotkey(id: string, combo: unknown, load: () => Record<string, SettingValue>, login: boolean | null,
  platform: ShellPlatform, refused: Record<string, string> = {}):
  { ok: true } | { ok: false; conflictWith: string } | { error: 'invalid_hotkey' } {
  const row = rowById(id)!;
  const name = typeof combo === 'string' ? hotkeyName(combo, allowsRightOption(row), platform) : null;
  if (name === null) return { error: 'invalid_hotkey' };
  const fixed = mainWindowKey(name, platform);
  if (fixed !== undefined) return { ok: false, conflictWith: fixed };
  const values = current(load(), login, platform, refused).values;
  if (values[row.item.key] !== name) {
    const other = ROWS.find((r) => isHotkey(r) && r.item.key !== row.item.key && values[r.item.key] === name);
    if (other) return { ok: false, conflictWith: itemLabel(other.item.key) };
  }
  return { ok: true };
}

export const isHotkeyRow = (id: string) => {
  const row = rowById(id);
  return row !== undefined && isHotkey(row);
};

/** What a save does beyond config.json that this shell runs. */
type SaveEffect =
  | { kind: 'revoke'; revoke: string; key: string }
  | { kind: 'loginItem'; on: boolean }
  /** `drag_inertia` or `look_at_cursor` changed; `id` is the action switch it sets. */
  | { kind: 'actionSwitch'; id: string; on: boolean }
  | { kind: 'stateAffectsBehavior'; on: boolean }
  | { kind: 'behaviorSwitches'; keys: string[] }
  /** The renderer takes these settings only at launch. */
  | { kind: 'restartAvatar' }
  /** `render_fps` or `battery_low_fps` changed. */
  | { kind: 'fps' }
  /** Each changed hot key with its new name, sorted by key; one moved onto another changed one's old key again after them. */
  | { kind: 'hotkeys'; saved: [string, string][] }
  /** The changed ones of LIVE_RENDER_KEYS in that order, then `framing`; only without `restartAvatar`. */
  | { kind: 'renderLive'; keys: string[] }
  /** `ui_language` changed: the shell's menus and pages take the language it resolves to. */
  | { kind: 'language' }
  /** The changed ones of AGENTD_LIVE_KEYS: agentd rereads them all from config.json (`POST /settings/changed`). */
  | { kind: 'agentdLive'; keys: string[] }
  /** `touch_regions`, `head_pat`, `cheek_pinch` or `greet_on_resume` changed. */
  | { kind: 'touch' }
  /** One of APPEARANCE_KEYS changed. */
  | { kind: 'appearance' }
  /** `render_weather` or `render_weather_intensity` changed. */
  | { kind: 'weather' };

/** The keys a running agentd takes from config.json without a restart. */
const AGENTD_LIVE_KEYS = ['mute', 'proactive_speech', 'interaction_preset', 'redact_sensitive', 'share_page_text', 'share_window_text',
  'share_typed_text', 'share_agent_sessions', 'share_screenshots', 'share_background_screenshots', 'voice_volume', 'ui_language'];
/** What the running renderer takes in a `set_render`. */
const LIVE_RENDER_KEYS = ['render_outline', 'render_light_yaw', 'render_light_pitch', 'render_light_strength',
  'render_camera_yaw', 'render_camera_pitch', 'render_facing_mode', 'render_ground_shadow',
  'render_camera_zoom', 'render_camera_sway', 'render_camera_track', 'render_dof', 'bust_camera_yaw', 'bust_camera_pitch',
  'bust_camera_distance', 'bust_camera_fov', 'bust_head', 'bust_size', 'bust_rise', 'bust_cover_taskbar', 'bust_edge',
  'step_sounds', 'step_sounds_volume', 'step_sounds_ground'];

interface SavePlan {
  /** Changed values to write, as config.json keeps them; empty when nothing changed. */
  write: Record<string, SettingValue>;
  effects: SaveEffect[];
  restart: Restart;
  /** A refused batch's message. */
  error?: string;
}

/** Merges `changes` into the current values of `saved`. A broken stored hot key stays the old value, so saving the default
 *  writes over it; a refused one is its name when it is cleared, so the clear is written. */
export function planSave(saved: Record<string, SettingValue>, login: boolean | null, changes: Record<string, SettingValue>,
  platform: ShellPlatform, refused: Record<string, string> = {}, packed: 'stable' | 'beta' = 'stable'): SavePlan {
  const state = current(saved, login, platform, refused, packed);
  const old = { ...state.values };
  for (const row of ROWS) if (state.broken[row.id] !== undefined) old[row.item.key] = saved[row.item.key]!;
  for (const row of ROWS) if (state.unregistered[row.id] !== undefined && changes[row.item.key] === '') old[row.item.key] = state.unregistered[row.id]!;
  const next = { ...old, ...changes };
  // A tier writes its rows; one of them changed alone makes 画质总档 自定义.
  const tier = qualityPreset(changes.render_quality);
  if (tier) Object.assign(next, tier);
  else if (QUALITY_KEYS.some((k) => changes[k] !== undefined && changes[k] !== old[k])) next.render_quality = 'custom';
  const hotkeys = ROWS.filter(isHotkey);
  for (const row of hotkeys) {
    if (changes[row.item.key] === undefined) continue;
    const name = next[row.item.key];
    if (typeof name !== 'string' || name === '') continue;
    const taken = hotkeys.find((r) => r.item.key !== row.item.key && next[r.item.key] === name);
    const other = mainWindowKey(name, platform) ?? (taken && itemLabel(taken.item.key));
    if (other !== undefined) {
      const caps = webHotkey(name, platform) ?? name;
      return { write: {}, effects: [], restart: 'none', error: i18n.t('settingsItems:messages.hotkeyTaken', { keys: platform === 'windows' ? windowsCaps(caps) : caps, other }) };
    }
  }
  const changed = Object.keys(next).filter((k) => old[k] !== next[k]);
  if (changed.length === 0) return { write: {}, effects: [], restart: 'none' };
  const write: Record<string, SettingValue> = {};
  for (const key of changed) write[key] = next[key]!;
  const effects: SaveEffect[] = [];
  // revokedKinds takes window text and the screenshots.
  for (const [id, revoke] of Object.entries(REVOKE_KINDS)) {
    const key = rowById(id)!.item.key;
    if (!['wintext', 'shot', 'bgshot'].includes(id) && old[key] === true && next[key] === false) effects.push({ kind: 'revoke', revoke, key });
  }
  for (const revoke of revokedKinds(contextPolicy(old), contextPolicy(next))) {
    const key = revoke === 'screenshots' ? 'share_screenshots' : revoke === 'background_screenshots' ? 'share_background_screenshots' : changed.includes('share_window_text') ? 'share_window_text' : 'screen_context_level';
    effects.push({ kind: 'revoke', revoke, key });
  }
  if (changed.includes('launch_at_login')) effects.push({ kind: 'loginItem', on: next.launch_at_login as boolean });
  for (const [key, id] of [['drag_inertia', 'drag_sway'], ['look_at_cursor', 'look_cursor']]) {
    if (changed.includes(key!)) effects.push({ kind: 'actionSwitch', id: id!, on: next[key!] as boolean });
  }
  if (changed.includes('state_affects_behavior')) effects.push({ kind: 'stateAffectsBehavior', on: next.state_affects_behavior as boolean });
  const behavior = ['stay_mode', 'framing', 'sit_on_windows', 'lean_on_edges', 'allow_window_push', 'reduce_motion'].filter((k) => changed.includes(k));
  if (behavior.length > 0) effects.push({ kind: 'behaviorSwitches', keys: behavior });
  if (['render_fps', 'battery_low_fps'].some((k) => changed.includes(k))) effects.push({ kind: 'fps' });
  const hotkeysChanged = hotkeys.map((r) => r.item.key).filter((k) => changed.includes(k)).sort();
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
  if (changed.includes('ui_language')) effects.push({ kind: 'language' });
  if (['render_weather', 'render_weather_intensity'].some((k) => changed.includes(k))) effects.push({ kind: 'weather' });
  const backend = changed.some((k) => rowByKey(k)?.item.restart === 'backend');
  return { write, effects, restart: backend ? 'backend' : restartAvatar ? 'avatar' : 'none' };
}

/** 留在原地: config.json `stay_mode` is `stay` or `framing` is `bust`. */
export const stayInPlace = (saved: Record<string, unknown>): boolean => saved.stay_mode === 'stay' || saved.framing === 'bust';

/** `PUT /behavior/switches`'s body from config.json; dockOpen, her hover buttons are open: she starts no free walk;
 *  reducedMotion, the system asks for less motion. */
export function behaviorSwitches(raw: Record<string, unknown>, platform: ShellPlatform, dockOpen: boolean, reducedMotion = false): Record<string, boolean> {
  const values = current(settingValues(raw), null, platform).values, bust = values.framing === 'bust';
  const body: Record<string, boolean> = {
    stay_in_place: stayInPlace(values),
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
