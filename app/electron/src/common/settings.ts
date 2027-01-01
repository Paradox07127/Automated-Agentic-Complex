// `settings.*` over config.json: the rows the web pages edit, by web id, with the items behind them. Reading and writing the file is
// the caller's.
import { isObject, oneOf } from './json.ts';
import { SETTING_ROWS } from './looks.ts';
import { itemKey, optionKey } from '../../../../protocol/i18n/settings-keys.mts';
import { PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { QUALITY_KEYS, QUALITY_TIERS, type QualityTier, tierOf, withQuality } from '../../../../protocol/settings/quality.mts';
import { type Setting, type SettingOption, SETTINGS } from '../../../../protocol/settings/settings.generated.mts';
import { i18n, tKey } from './i18n.ts';
import type { OpAnswer } from './op-types.ts';
import { hotkeyLabel, PAGE_KEYS } from '../../../../protocol/ui-bridge/hotkey.mts';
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

/** A row's name in the display language. */
export function itemLabel(key: string): string {
  return tKey(itemKey(key));
}

/** An option's name in the display language. */
function optionLabel(key: string, value: string): string {
  return tKey(optionKey(key, value));
}

/** Schema order: the plug-in switches (config.json's `plugins` object) stand before the character page's rows. */
const CHARACTER = SETTINGS.findIndex((s) => s.id === 'beh.window');
export const ROWS: readonly Setting[] = [
  ...SETTINGS.slice(0, CHARACTER),
  ...PLUGINS.map((p): Setting => ({ key: `plugins.${p.id}`, id: `plugins.${p.id}`, kind: 'toggle', default: p.default,
    restart: p.restart, ...(p.restart === 'none' && { live: 'agentd' }) })),
  ...SETTINGS.slice(CHARACTER),
];

const defaultOf = (row: Setting, platform: ShellPlatform): SettingValue => (platform === 'windows' ? row.windowsDefault : undefined) ?? row.default;
export type CaptureMode = 'always' | 'together' | 'never';
/** 录屏或共享屏幕时把她藏起来; config.json may still hold the switch it was before (`false`: off). `together`, only while the screen
 *  is shared with her, is Windows's alone. */
export function captureMode(saved: Record<string, unknown>, platform: ShellPlatform): CaptureMode {
  const value = saved.hide_on_screen_capture ?? defaultOf(rowByKey('hide_on_screen_capture')!, platform);
  if (value === false || value === 'together') return platform === 'windows' ? 'together' : 'never';
  return value === 'never' ? 'never' : 'always';
}

/** A switch while the user has not said whether it may read what an earlier version did not: it is off, the pages read null, and
 *  agentd keeps what that version gathered until the answer. */
export const ASK = 'ask';

/** Whether config.json has never held 语音 (`plugins.voice`), which a first launch then sets by the machine. */
export const voiceUnset = (saved: Record<string, unknown>): boolean => !(isObject(saved.plugins) && Object.hasOwn(saved.plugins, 'voice'));

/** What a first launch writes from agentd's `voice_slow`: 语音 on, and her voice muted where it would be slow; nothing once
 *  config.json holds 语音 or while `slow` is unknown. */
export function firstVoice(saved: Record<string, unknown>, slow: unknown): Record<string, SettingValue> {
  return voiceUnset(saved) && typeof slow === 'boolean' ? { ...(slow && { mute: true }), 'plugins.voice': true } : {};
}

export const rowById = (id: string) => ROWS.find((r) => r.id === id);
const rowByKey = (key: string) => ROWS.find((r) => r.key === key);
const isHotkey = (row: Setting) => row.kind === 'hotkey';
/** What a row's hot key may be. `hold`: a global one, or right Option (on Windows also right Ctrl) alone, which only push-to-talk takes;
 *  `window` and `page`: Setting's `scope`. */
export type HotkeyRule = 'global' | 'hold' | 'window' | 'page';
export const ruleOf = (row: Setting): HotkeyRule => row.scope ?? (row.id === 'hk_ptt' ? 'hold' : 'global');

// MARK: hot keys

/** The helper connection's own failures: they do not say which key the helper holds. */
export const UNSURE = ['helper_timeout', 'protocol_error', 'helper_exited'] as const;

const MODIFIERS: ReadonlyMap<string, string> = new Map(Object.entries({ control: 'control', ctrl: 'control', option: 'option', alt: 'option', shift: 'shift', command: 'command', cmd: 'command' }));
const HOTKEY_KEYS: ReadonlySet<string> = new Set(['space', ...'abcdefghijklmnopqrstuvwxyz', ...'0123456789', ...Array.from({ length: 12 }, (_, i) => `f${i + 1}`)]);

/** The one check of a hot key's name. Lower case, full modifier names in a fixed order, each once; null for a name it refuses:
 *  one without ⌃, ⌥ or ⌘ unless the key is a function key or the rule `page`, and a right key alone without `hold`. `right_control` is
 *  Windows's only: the macOS helper does not know it. */
export function canonicalHotkey(hotkey: string, platform: ShellPlatform, rule: HotkeyRule): string | null {
  const lower = hotkey.toLowerCase();
  if (lower === 'right_option' || (lower === 'right_control' && platform === 'windows')) return rule === 'hold' ? lower : null;
  const parts = lower.split('+');
  const key = parts.at(-1)!;
  if (!HOTKEY_KEYS.has(key) && !((rule === 'window' || rule === 'page') && Object.hasOwn(PAGE_KEYS, key))) return null;
  const held = new Set<string>();
  for (const part of parts.slice(0, -1)) {
    const name = MODIFIERS.get(part);
    if (!name) return null;
    held.add(name);
  }
  // The Windows helper refuses the Win key: the system keeps it.
  if (platform === 'windows' && held.has('command')) return null;
  const names = ['control', 'option', 'shift', 'command'].filter((m) => held.has(m));
  return rule === 'page' || /^f\d/.test(key) || names.some((m) => m !== 'shift') ? [...names, key].join('+') : null;
}

/** A config.json name as the user reads it; the name itself when it is no hot key. */
export function hotkeyCaps(name: string, platform: ShellPlatform): string {
  const canonical = canonicalHotkey(name, platform, 'hold') ?? canonicalHotkey(name, platform, 'page');
  return canonical === null ? name : hotkeyLabel(canonical, platform, i18n.t('appCommon:hotkey.right'));
}

/** `desktop.onState`'s `hotkeys`: these rows' names by web id; a name that is no hot key is left out. */
export function desktopHotkeys(saved: Record<string, unknown>, platform: ShellPlatform): Record<string, string> {
  const names: Record<string, string> = {};
  for (const id of ['hk_ptt', 'hk_quick', 'hk_look', 'hk_hide', 'hk_pass', 'hk_wheel', 'hk_page_chat', 'hk_page_tasks', 'hk_page_memory', 'hk_page_features']) {
    const row = rowById(id)!, stored = saved[row.key];
    const name = canonicalHotkey(typeof stored === 'string' ? stored : String(defaultOf(row, platform)), platform, ruleOf(row));
    if (name !== null) names[id] = name;
  }
  return names;
}

/** The main window's keys the shell itself acts on, `hk_page_*` and `hk_close`, by web id; one the user cleared is ''. */
export function windowHotkeys(saved: Record<string, unknown>, platform: ShellPlatform): Record<string, string> {
  const { values } = current(settingValues(saved), null, platform);
  return Object.fromEntries(ROWS.filter((r) => r.id.startsWith('hk_page_') || r.id === 'hk_close').map((r) => [r.id, values[r.key] as string]));
}

type HeldKey = SettingOption<'figure_key'>;
/** The keys held to turn and resize her and, with it, to raise her. */
export function figureKeys(saved: Record<string, unknown>, platform: ShellPlatform): { figure: HeldKey; rise: HeldKey } {
  const { values } = current(settingValues(saved), null, platform);
  return { figure: values.figure_key as HeldKey, rise: values.figure_rise_key as HeldKey };
}
/** The key held as she is let go over a window, to ask about it. */
export const askKey = (saved: Record<string, unknown>, platform: ShellPlatform): HeldKey =>
  current(settingValues(saved), null, platform).values.window_ask_key as HeldKey;

/** The most bytes the baked dances take, from config.json's 舞蹈缓存上限. */
export const danceCacheBytes = (saved: Record<string, unknown>): number =>
  (current(settingValues(saved), null, 'mac').values.dance_cache_gb as number) * 1e9;

// MARK: rows

/** A choice's values on this system. */
const optionsOf = (row: Extract<Setting, { kind: 'choice' | 'dropdown' }>, platform: ShellPlatform) =>
  row.options.filter((value) => value !== (platform === 'windows' ? row.macOption : row.windowsOption));

function accepts(row: Setting, value: SettingValue, platform: ShellPlatform): boolean {
  switch (row.kind) {
    case 'toggle': return typeof value === 'boolean';
    case 'choice': case 'dropdown': return typeof value === 'string' && optionsOf(row, platform).includes(value);
    case 'slider': return typeof value === 'number' && value >= row.min && value <= row.max;
    case 'number': return value === '' || typeof value === 'number' && Number.isFinite(value);
    default: return typeof value === 'string';
  }
}

/** Without `glass` (the system draws no window glass) 窗口背景 defaults to 不透明. */
export function schema(platform: ShellPlatform, glass = true): OpAnswer<'settings.schema'> {
  return ROWS.map((row) => {
    const def = !glass && row.id === 'winBg' ? 'opaque' : defaultOf(row, platform);
    const entry = { id: row.id, label: itemLabel(row.key), default: def, restart: row.restart, ...(row.revoke && { destructive: true }) };
    if (row.kind === 'choice' || row.kind === 'dropdown') {
      return { ...entry, kind: 'select', options: optionsOf(row, platform).map((value) => ({ value, label: optionLabel(row.key, value) })) };
    }
    return row.kind === 'slider' ? { ...entry, kind: row.kind, min: row.min, max: row.max, step: row.step, format: row.format } : { ...entry, kind: row.kind };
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
 *  there is one; 更新渠道 never saved, `packed`, the channel the build was packed with (null: run from the repository, where
 *  开发者模式 is on until saved). An empty hot key is no hot key, and so
 *  is one in `refused` (the names that did not register, by config key), stored or the default. */
export function current(saved: Record<string, SettingValue>, login: boolean | null, platform: ShellPlatform,
  refused: Record<string, string> = {}, packed: 'stable' | 'beta' | null = 'stable'): Current {
  const values: Record<string, SettingValue> = {}, broken: Record<string, string> = {}, unregistered: Record<string, string> = {};
  const kept: Record<string, string> = {};
  for (const row of ROWS) {
    const key = row.key, fallback = defaultOf(row, platform);
    const stored: SettingValue | undefined = saved[key];
    if (isHotkey(row)) {
      const name = typeof stored === 'string' ? (stored === '' ? '' : canonicalHotkey(stored, platform, ruleOf(row))) : null;
      const asked = canonicalHotkey(refused[key] ?? '', platform, ruleOf(row));
      values[key] = name ?? fallback;
      if (name === null && stored !== undefined) {
        broken[row.id] = String(stored);
      } else if (values[key] !== '' && asked === values[key]) {
        // Saving the same name again then counts as a change, which registers it again.
        unregistered[row.id] = asked;
        values[key] = '';
      } else if (values[key] !== '' && asked !== null) {
        kept[row.id] = asked;
      }
    } else {
      values[key] = stored !== undefined && accepts(row, stored, platform) ? stored : fallback;
    }
  }
  values.hide_on_screen_capture = captureMode(saved, platform);
  // 模型面数 was once a share of the triangles.
  if (saved.render_model_detail === '75' || saved.render_model_detail === '50') values.render_model_detail = '2';
  // 画质总档 never saved, or a stored tier its rows do not match, reads as the tier its rows match. A tier once stood for no 锐化
  // and each for the original 贴图分辨率, which a save left out as the default, and had no 显卡忙时降低渲染比例 or 边缘光阴影.
  const tier = saved.render_quality;
  if (tier !== 'custom') {
    const rows = typeof tier === 'string' && Object.hasOwn(QUALITY_TIERS, tier) && QUALITY_TIERS[tier as QualityTier];
    const today = { ...values };
    if (rows && values.render_sharpen === 0) today.render_sharpen = rows.render_sharpen;
    if (rows && saved.render_rim_shadows === undefined) today.render_rim_shadows = rows.render_rim_shadows;
    if (rows && saved.render_auto_scale === undefined) today.render_auto_scale = rows.render_auto_scale;
    if (rows && (saved.render_texture_limit ?? '0') === '0') today.render_texture_limit = rows.render_texture_limit;
    if (tierOf(today) === tier) Object.assign(values, today);
    values.render_quality = tierOf(values);
  }
  if (login !== null) values.launch_at_login = login;
  if (saved.update_channel === undefined) values.update_channel = packed ?? 'stable';
  if (saved.dev_mode === undefined) values.dev_mode = packed === null;
  return { values, broken, unregistered, kept, loginFromSystem: login !== null };
}

/** Without `glass` 窗口背景 reads 不透明 with the reason. `refusedCodes` has the helper's error
 *  code for names in `refused`, by config key: a `permission_denied` row says so and gets `statusActions`, errors.json action
 *  ids, which the snapshot holds only when some row has one. */
export function snapshot(saved: Record<string, SettingValue>, login: boolean | null, cameraBust: boolean,
  platform: ShellPlatform, refused: Record<string, string> = {}, glass = true, packed: 'stable' | 'beta' | null = 'stable',
  refusedCodes: Record<string, string> = {}): OpAnswer<'settings.read'> {
  const state = current(saved, login, platform, refused, packed);
  const statuses: Record<string, string> = {}, statusActions: Record<string, string[]> = {};
  for (const [id, raw] of Object.entries(state.broken)) statuses[id] = i18n.t('settingsItems:messages.brokenHotkey', { raw });
  const caps = (name: string) => hotkeyCaps(name, platform);
  const ungranted = (id: string, name: string) => {
    if (refusedCodes[rowById(id)!.key] !== 'permission_denied') return false;
    statuses[id] = i18n.t('settingsItems:messages.hotkeyNeedsPermission', { keys: caps(name) });
    statusActions[id] = ['open_permissions'];
    return true;
  };
  for (const [id, name] of Object.entries(state.unregistered)) {
    if (ungranted(id, name)) continue;
    statuses[id] = i18n.t(oneOf(UNSURE, refusedCodes[rowById(id)!.key] ?? '') ?'appCommon:hotkey.pending' : 'settingsItems:messages.unregisteredHotkey', { keys: caps(name) });
  }
  for (const [id, name] of Object.entries(state.kept)) {
    if (ungranted(id, name)) continue;
    statuses[id] = i18n.t('settingsItems:messages.unregisteredHotkeyKept', { keys: caps(name), kept: caps(String(state.values[rowById(id)!.key])) });
  }
  if (!state.loginFromSystem) statuses.login = i18n.t('settingsItems:messages.loginDev');
  if (!cameraBust) statuses['beh.framing'] = i18n.t('settingsItems:messages.noBust');
  const values: OpAnswer<'settings.read'>['saved'] = valuesById(state.values);
  for (const row of ROWS) if (saved[row.key] === ASK) values[row.id] = null;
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

/** A refused save batch; `message` is the page's `error`. */
export class Rejection extends Error {}

/** `changes` by config key; refuses ids outside the schema and values a row does not take. null is the row's
 *  default; "" clears a hot key. */
export function parseChanges(changes: Record<string, unknown>, platform: ShellPlatform): Record<string, SettingValue> {
  const values: Record<string, SettingValue> = {};
  for (const [id, value] of Object.entries(changes)) {
    const row = rowById(id);
    if (!row) throw new Rejection(i18n.t('settingsItems:messages.notHere', { id }));
    values[row.key] = parseValue(value, row, platform);
  }
  return values;
}

function parseValue(raw: unknown, row: Setting, platform: ShellPlatform): SettingValue {
  if (raw === null) return defaultOf(row, platform);
  if (typeof raw === 'boolean' || typeof raw === 'number' || typeof raw === 'string') {
    const value: SettingValue = raw;
    if (isHotkey(row)) {
      if (typeof value === 'string') {
        const name = value === '' ? '' : canonicalHotkey(value, platform, ruleOf(row));
        if (name !== null) return name;
      }
    } else if (accepts(row, value, platform)) {
      return value;
    }
  }
  let allowed: string;
  if (row.kind === 'choice' || row.kind === 'dropdown') {
    allowed = i18n.t('settingsItems:messages.choices', { list: optionsOf(row, platform).map((value) => i18n.t('settingsItems:messages.choice', { value, label: optionLabel(row.key, value) })).join(' / ') });
  } else if (row.kind === 'hotkey') {
    allowed = i18n.t(`settingsItems:messages.${row.scope === 'page' ? 'hotkeyRulePage' : ruleOf(row) === 'hold' ? 'hotkeyRuleRightOption' : 'hotkeyRule'}`);
  }
  else if (row.kind === 'slider') allowed = i18n.t('settingsItems:messages.range', { min: row.min.toFixed(1), max: row.max.toFixed(1) });
  else if (row.kind === 'number') allowed = i18n.t('settingsItems:messages.numberRule');
  else if (row.kind === 'text') allowed = i18n.t('appCommon:config.textRule');
  else allowed = i18n.t('settingsItems:messages.boolRule');
  const value = isHotkey(row) && typeof raw === 'string' ? hotkeyLabel(raw, platform, i18n.t('appCommon:hotkey.right')) : describe(raw);
  throw new Rejection(i18n.t('settingsItems:messages.cannotSet', { label: itemLabel(row.key), value, allowed }));
}

/** What ⌘ (Ctrl on Windows) with these keys does in every window, by its name under `menus:app`; no hot key of ours takes one. */
const EDIT_KEYS: Readonly<Record<string, string>> = { q: 'quit', z: 'undo', 'shift+z': 'redo', x: 'cut', c: 'copy', v: 'paste', a: 'selectAll', m: 'minimize' };

/** What key `name` does already where `row`'s hot key would work. */
function fixedUse(name: string, row: Setting, platform: ShellPlatform): string | undefined {
  if (name === 'f2') return i18n.t('settingsItems:messages.hotkeyRename');
  // QuickInputBox takes J with either key; on Windows `command` is no hot key at all.
  if (!row.scope && (name === 'command+j' || name === 'control+j')) return i18n.t('settingsItems:messages.hotkeyOpenChat');
  const id = Object.entries(EDIT_KEYS).find(([key]) => {
    const parts = key.split('+'), last = parts.pop()!;
    return name === (platform === 'windows' ? ['control', ...parts, last] : [...parts, 'command', last]).join('+');
  })?.[1];
  return id && tKey(`menus:app.${id}`);
}

/** protocol.ts `HotkeyCheck` of `combo` for row `id` against the other hot keys in `saved` and the editing keys. */
export function validateHotkey(id: string, combo: unknown, load: () => Record<string, SettingValue>, login: boolean | null,
  platform: ShellPlatform, refused: Record<string, string> = {}):
  { ok: true } | { ok: false; conflictWith: string } | { error: 'invalid_hotkey' } {
  const row = rowById(id)!;
  const name = typeof combo === 'string' ? canonicalHotkey(combo, platform, ruleOf(row)) : null;
  if (name === null) return { error: 'invalid_hotkey' };
  const fixed = fixedUse(name, row, platform);
  if (fixed !== undefined) return { ok: false, conflictWith: fixed };
  const { values, unregistered } = current(load(), login, platform, refused);
  if (values[row.key] !== name) {
    const other = ROWS.find((r) => isHotkey(r) && r.key !== row.key && (values[r.key] === name || unregistered[r.id] === name));
    if (other) return { ok: false, conflictWith: itemLabel(other.key) };
  }
  return { ok: true };
}

export const isHotkeyRow = (id: string) => {
  const row = rowById(id);
  return row !== undefined && isHotkey(row);
};

/** What a save does beyond config.json that this shell runs. */
type SaveEffect =
  | { kind: 'loginItem'; on: boolean }
  /** A setting among her motions changed; `id` is its row there. */
  | { kind: 'actionSwitch'; id: string; on: boolean }
  /** The renderer takes these settings only at launch. */
  | { kind: 'restartAvatar' }
  /** `render_fps` or `battery_low_fps` changed. */
  | { kind: 'fps' }
  /** Each changed hot key with its new name, sorted by key; one moved onto another changed one's old key again after them. */
  | { kind: 'hotkeys'; saved: [string, string][] }
  /** The changed rows with `live: 'renderer'`, then `framing`; only without `restartAvatar`. */
  | { kind: 'renderLive'; keys: string[] }
  /** `ui_language` changed: the shell's menus and pages take the language it resolves to. */
  | { kind: 'language' }
  /** The changed rows with `live: 'agentd'`: agentd rereads them all from config.json (`POST /settings/changed`). */
  | { kind: 'agentdLive'; keys: string[] }
  /** `touch_regions`, `cheek_pinch`, `greet_on_resume`, `figure_key` or `figure_rise_key` changed. */
  | { kind: 'touch' }
  /** A row with `live: 'appearance'` changed. */
  | { kind: 'appearance' }
  /** `sound_output_device` changed. */
  | { kind: 'soundOutput' };

interface SavePlan {
  /** Changed values to write, as config.json keeps them; empty when nothing changed. */
  write: Record<string, SettingValue>;
  /** What every asked and every written key now holds. */
  values: Record<string, SettingValue>;
  effects: SaveEffect[];
  restart: Setting['restart'];
  /** A refused batch's message. */
  error?: string;
}

/** Merges `changes` into the current values of `saved`. A broken stored hot key stays the old value, so saving the default
 *  writes over it; a refused one is its name when it is cleared, so the clear is written. */
export function planSave(saved: Record<string, SettingValue>, login: boolean | null, changes: Record<string, SettingValue>,
  platform: ShellPlatform, refused: Record<string, string> = {}, packed: 'stable' | 'beta' | null = 'stable'): SavePlan {
  const state = current(saved, login, platform, refused, packed);
  const old = { ...state.values };
  for (const row of ROWS) if (state.broken[row.id] !== undefined) old[row.key] = saved[row.key]!;
  for (const row of ROWS) if (saved[row.key] === ASK) old[row.key] = ASK;
  for (const row of ROWS) if (state.unregistered[row.id] !== undefined && changes[row.key] === '') old[row.key] = state.unregistered[row.id]!;
  const next = withQuality(old, changes);
  // One key cannot both turn her and raise her: the row not changed takes the other's old key.
  if (next.figure_key === next.figure_rise_key) {
    if (next.figure_key !== old.figure_key) next.figure_rise_key = old.figure_key!;
    else next.figure_key = old.figure_rise_key!;
  }
  const hotkeys = ROWS.filter(isHotkey);
  for (const row of hotkeys) {
    if (changes[row.key] === undefined) continue;
    const name = next[row.key];
    if (typeof name !== 'string' || name === '') continue;
    const taken = hotkeys.find((r) => r.key !== row.key && (next[r.key] === name || (changes[r.key] === undefined && state.unregistered[r.id] === name)));
    const other = fixedUse(name, row, platform) ?? (taken && itemLabel(taken.key));
    if (other !== undefined) {
      return { write: {}, values: {}, effects: [], restart: 'none', error: i18n.t('settingsItems:messages.hotkeyTaken', { keys: hotkeyCaps(name, platform), other }) };
    }
  }
  const changed = Object.keys(next).filter((k) => old[k] !== next[k]);
  const values = Object.fromEntries([...Object.keys(changes), ...changed].map((k) => [k, next[k]!]));
  if (changed.length === 0) return { write: {}, values, effects: [], restart: 'none' };
  const write: Record<string, SettingValue> = {};
  for (const key of changed) write[key] = next[key]!;
  // The rows a tier stood for, once it no longer does.
  if (write.render_quality === 'custom') for (const key of QUALITY_KEYS) if (saved[key] !== next[key]) write[key] = next[key]!;
  const effects: SaveEffect[] = [];
  if (changed.includes('launch_at_login')) effects.push({ kind: 'loginItem', on: next.launch_at_login as boolean });
  for (const [id, key] of Object.entries(SETTING_ROWS)) {
    if (changed.includes(key)) effects.push({ kind: 'actionSwitch', id, on: next[key] as boolean });
  }
  if (['render_fps', 'battery_low_fps'].some((k) => changed.includes(k))) effects.push({ kind: 'fps' });
  const hotkeysChanged = hotkeys.map((r) => r.key).filter((k) => changed.includes(k)).sort();
  if (hotkeysChanged.length > 0) {
    const retries = hotkeysChanged.filter((k) => next[k] !== '' && hotkeysChanged.some((o) => o !== k && old[o] === next[k]));
    effects.push({ kind: 'hotkeys', saved: [...hotkeysChanged, ...retries].map((k) => [k, next[k] as string]) });
  }
  const restartAvatar = changed.some((k) => rowByKey(k)?.restart === 'avatar');
  if (restartAvatar) effects.push({ kind: 'restartAvatar' });
  const changedLive = (live: Setting['live']) => ROWS.filter((r) => r.live === live && changed.includes(r.key)).map((r) => r.key);
  const live = changedLive('renderer');
  // 半身 frames her from the waist up.
  if (changed.includes('framing')) live.push('framing');
  if (platform === 'windows' && changed.includes('hide_on_screen_capture')) live.push('hide_on_screen_capture');
  if (live.length > 0 && !restartAvatar) effects.push({ kind: 'renderLive', keys: live });
  const agentdLive = changedLive('agentd');
  if (agentdLive.length > 0) effects.push({ kind: 'agentdLive', keys: agentdLive });
  if (['touch_regions', 'cheek_pinch', 'greet_on_resume', 'figure_key', 'figure_rise_key'].some((k) => changed.includes(k))) effects.push({ kind: 'touch' });
  if (changedLive('appearance').length > 0) effects.push({ kind: 'appearance' });
  if (changed.includes('ui_language')) effects.push({ kind: 'language' });
  if (changed.includes('sound_output_device')) effects.push({ kind: 'soundOutput' });
  const backend = changed.some((k) => rowByKey(k)?.restart === 'backend');
  return { write, values, effects, restart: backend ? 'backend' : restartAvatar ? 'avatar' : 'none' };
}

/** 留在原地: config.json `stay_mode` is `stay` or `framing` is `bust`, as agentd's apply_live_settings has it for her walks; here for
 *  what moves her window and the desktop menu, which go on without agentd. */
export const stayInPlace = (saved: Record<string, unknown>): boolean => saved.stay_mode === 'stay' || saved.framing === 'bust';

/** Config values as the pages hold them, by web id. */
export const valuesById = (values: Record<string, SettingValue>): Record<string, SettingValue> =>
  Object.fromEntries(ROWS.filter((r) => Object.hasOwn(values, r.key)).map((r) => [r.id, values[r.key]!]));

/** notApplied: the web ids of the config keys whose effect failed, in schema order. */
export const idsOfKeys = (keys: string[]) => ROWS.filter((r) => keys.includes(r.key)).map((r) => r.id);
