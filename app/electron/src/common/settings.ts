// `settings.*` over config.json: the rows the web pages edit, by web id, with the items behind them. Reading and writing the file is
// the caller's.
import { isObject, oneOf } from './json.ts';
import { itemKey, optionKey } from '../../../../protocol/i18n/settings-keys.mts';
import { PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { QUALITY_ROWS, QUALITY_TIERS, qualityPreset } from '../../../../protocol/settings/quality.mts';
import { type Setting, SETTINGS } from '../../../../protocol/settings/settings.generated.mts';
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

/** A row's name in the display language. */
export function itemLabel(key: string): string {
  return tKey(itemKey(key));
}

/** An option's name in the display language. */
export function optionLabel(key: string, value: string): string {
  return tKey(optionKey(key, value));
}

/** Schema order: the plug-in switches (config.json's `plugins` object) stand before the character page's rows. */
const CHARACTER = SETTINGS.findIndex((s) => s.id === 'beh.sit');
export const ROWS: readonly Setting[] = [
  ...SETTINGS.slice(0, CHARACTER),
  ...PLUGINS.map((p): Setting => ({ key: `plugins.${p.id}`, id: `plugins.${p.id}`, group: 'plugins', kind: 'toggle', default: p.default, restart: 'backend' })),
  ...SETTINGS.slice(CHARACTER),
];

const defaultOf = (row: Setting, platform: ShellPlatform): SettingValue => (platform === 'windows' ? row.windowsDefault : undefined) ?? row.default;
const QUALITY_KEYS = Object.values(QUALITY_ROWS);
const tierOf = (values: Record<string, SettingValue>): string =>
  Object.entries(QUALITY_TIERS).find(([, rows]) => QUALITY_KEYS.every((k) => rows[k] === values[k]))?.[0] ?? 'custom';

/** Whether config.json has never held 语音 (`plugins.voice`), which a first launch then sets by the machine. */
export const voiceUnset = (saved: Record<string, unknown>): boolean => !(isObject(saved.plugins) && Object.hasOwn(saved.plugins, 'voice'));

/** What a first launch writes for 语音 from agentd's `voice_slow`: off where her voice would be slow, else on; nothing once
 *  config.json holds it or while `slow` is unknown. */
export function firstVoice(saved: Record<string, unknown>, slow: unknown): Record<string, SettingValue> {
  return voiceUnset(saved) && typeof slow === 'boolean' ? { 'plugins.voice': !slow } : {};
}

export const rowById = (id: string) => ROWS.find((r) => r.id === id);
const rowByKey = (key: string) => ROWS.find((r) => r.key === key);
const isHotkey = (row: Setting) => row.kind === 'hotkey';
/** Only push-to-talk may be right Option (or, on Windows, right Ctrl) alone. */
export const allowsRightOption = (row: Setting) => row.id === 'hk_ptt';

/** config.json keys that start the app's processes: only the file may change them. */
const LAUNCH_KEYS: ReadonlySet<string> = new Set(['avatar_app', 'avatar_executable', 'python', 'agentd_dir', 'avatar_args', 'support_dir',
  'agentd_state_dir', 'character_catalog']);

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
    const row = rowById(id)!, stored = saved[row.key];
    const web = webHotkey(typeof stored === 'string' ? stored : String(defaultOf(row, platform)), platform);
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

function accepts(row: Setting, value: SettingValue): boolean {
  switch (row.kind) {
    case 'toggle': return typeof value === 'boolean';
    case 'choice': case 'dropdown': return typeof value === 'string' && row.options.includes(value);
    case 'slider': return typeof value === 'number' && value >= row.min && value <= row.max;
    default: return typeof value === 'string';
  }
}

const webValue = (row: Setting, value: SettingValue, platform: ShellPlatform): SettingValue =>
  (isHotkey(row) && typeof value === 'string' ? webHotkey(value, platform) ?? value : value);

/** protocol.ts `SettingSchema[]`, plus `default` and `restart`; without `glass` (the system draws no window glass) 窗口背景
 *  defaults to 不透明. */
export function schema(platform: ShellPlatform, glass = true): Record<string, unknown>[] {
  return ROWS.map((row) => {
    const def = !glass && row.id === 'winBg' ? 'opaque' : defaultOf(row, platform);
    const label = platform === 'windows' && row.windowsTitle ? tKey(`settingsItems:itemsWindows.${row.key}`) : itemLabel(row.key);
    const entry: Record<string, unknown> = { id: row.id, group: row.group, label, default: webValue(row, def, platform), kind: row.kind };
    if (row.kind === 'choice' || row.kind === 'dropdown') {
      entry.kind = 'select';
      entry.options = row.options.map((value) => ({ value, label: optionLabel(row.key, value) }));
    } else if (row.kind === 'slider') Object.assign(entry, { min: row.min, max: row.max, step: row.step, format: row.format });
    entry.restart = row.restart;
    if (row.revoke) entry.destructive = true;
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
    const key = row.key, fallback = defaultOf(row, platform);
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
      values[key] = stored !== undefined && accepts(row, stored) ? stored : fallback;
    }
  }
  // 画质总档 never saved, or a stored tier its rows no longer match, reads as the tier its rows match.
  if (saved.render_quality === undefined || !accepts(rowByKey('render_quality')!, saved.render_quality)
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
  const values = Object.fromEntries(ROWS.map((row) => [row.id, webValue(row, state.values[row.key]!, platform)]));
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
    values[row.key] = parseValue(changes[id], row, platform);
  }
  return values;
}

function parseValue(raw: unknown, row: Setting, platform: ShellPlatform): SettingValue {
  if (raw === null) return defaultOf(row, platform);
  if (typeof raw === 'boolean' || typeof raw === 'number' || typeof raw === 'string') {
    const value: SettingValue = raw;
    if (isHotkey(row)) {
      if (typeof value === 'string') {
        const name = value === '' ? '' : hotkeyName(value, allowsRightOption(row), platform);
        if (name !== null) return name;
      }
    } else if (accepts(row, value)) {
      return value;
    }
  }
  let allowed: string;
  if (row.kind === 'choice' || row.kind === 'dropdown') {
    allowed = i18n.t('settingsItems:messages.choices', { list: row.options.map((value) => i18n.t('settingsItems:messages.choice', { value, label: optionLabel(row.key, value) })).join(' / ') });
  } else if (row.kind === 'hotkey') {
    allowed = allowsRightOption(row) ? (platform === 'windows' ? i18n.t('settingsItems:messages.hotkeyRuleRightBoth')
      : i18n.t('settingsItems:messages.hotkeyRuleRightOption')) : i18n.t('settingsItems:messages.hotkeyRule');
  }
  else if (row.kind === 'slider') allowed = i18n.t('settingsItems:messages.range', { min: row.min.toFixed(1), max: row.max.toFixed(1) });
  else if (row.kind === 'text') allowed = i18n.t('appCommon:config.textRule');
  else allowed = i18n.t('settingsItems:messages.boolRule');
  const shown = row.kind === 'hotkey' && platform === 'windows' ? windowsCaps : (s: string) => s;
  throw new Rejection(i18n.t('settingsItems:messages.cannotSet', { label: itemLabel(row.key), value: shown(describe(raw)), allowed: shown(allowed) }));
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
  if (values[row.key] !== name) {
    const other = ROWS.find((r) => isHotkey(r) && r.key !== row.key && values[r.key] === name);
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
  /** The changed rows with `live: 'renderer'`, then `framing`; only without `restartAvatar`. */
  | { kind: 'renderLive'; keys: string[] }
  /** `ui_language` changed: the shell's menus and pages take the language it resolves to. */
  | { kind: 'language' }
  /** The changed rows with `live: 'agentd'`: agentd rereads them all from config.json (`POST /settings/changed`). */
  | { kind: 'agentdLive'; keys: string[] }
  /** `touch_regions`, `head_pat`, `cheek_pinch` or `greet_on_resume` changed. */
  | { kind: 'touch' }
  /** A row with `live: 'appearance'` changed. */
  | { kind: 'appearance' }
  /** `render_weather` changed. */
  | { kind: 'weather' }
  /** `sound_output_device` changed. */
  | { kind: 'soundOutput' };

interface SavePlan {
  /** Changed values to write, as config.json keeps them; empty when nothing changed. */
  write: Record<string, SettingValue>;
  effects: SaveEffect[];
  restart: Setting['restart'];
  /** A refused batch's message. */
  error?: string;
}

/** Merges `changes` into the current values of `saved`. A broken stored hot key stays the old value, so saving the default
 *  writes over it; a refused one is its name when it is cleared, so the clear is written. */
export function planSave(saved: Record<string, SettingValue>, login: boolean | null, changes: Record<string, SettingValue>,
  platform: ShellPlatform, refused: Record<string, string> = {}, packed: 'stable' | 'beta' = 'stable'): SavePlan {
  const state = current(saved, login, platform, refused, packed);
  const old = { ...state.values };
  for (const row of ROWS) if (state.broken[row.id] !== undefined) old[row.key] = saved[row.key]!;
  for (const row of ROWS) if (state.unregistered[row.id] !== undefined && changes[row.key] === '') old[row.key] = state.unregistered[row.id]!;
  const next = { ...old, ...changes };
  // A tier writes its rows; one of them changed alone makes 画质总档 自定义.
  const tier = qualityPreset(changes.render_quality);
  if (tier) Object.assign(next, tier);
  else if (QUALITY_KEYS.some((k) => changes[k] !== undefined && changes[k] !== old[k])) next.render_quality = 'custom';
  const hotkeys = ROWS.filter(isHotkey);
  for (const row of hotkeys) {
    if (changes[row.key] === undefined) continue;
    const name = next[row.key];
    if (typeof name !== 'string' || name === '') continue;
    const taken = hotkeys.find((r) => r.key !== row.key && next[r.key] === name);
    const other = mainWindowKey(name, platform) ?? (taken && itemLabel(taken.key));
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
  for (const { id, key, revoke } of ROWS) {
    if (revoke && !['wintext', 'shot', 'bgshot'].includes(id) && old[key] === true && next[key] === false) effects.push({ kind: 'revoke', revoke, key });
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
  const hotkeysChanged = hotkeys.map((r) => r.key).filter((k) => changed.includes(k)).sort();
  if (hotkeysChanged.length > 0) {
    const retries = hotkeysChanged.filter((k) => {
      const key = canonicalHotkey(next[k] as string, platform);
      return key !== null && hotkeysChanged.some((o) => o !== k && typeof old[o] === 'string' && canonicalHotkey(old[o] as string, platform) === key);
    });
    effects.push({ kind: 'hotkeys', saved: [...hotkeysChanged, ...retries].map((k) => [k, next[k] as string]) });
  }
  const restartAvatar = changed.some((k) => rowByKey(k)?.restart === 'avatar')
    || (platform === 'windows' && changed.includes('hide_on_screen_capture'));
  if (restartAvatar) effects.push({ kind: 'restartAvatar' });
  const changedLive = (live: Setting['live']) => ROWS.filter((r) => r.live === live && changed.includes(r.key)).map((r) => r.key);
  const live = changedLive('renderer');
  // 半身 frames her from the waist up.
  if (changed.includes('framing')) live.push('framing');
  if (live.length > 0 && !restartAvatar) effects.push({ kind: 'renderLive', keys: live });
  const agentdLive = changedLive('agentd');
  if (agentdLive.length > 0) effects.push({ kind: 'agentdLive', keys: agentdLive });
  if (['touch_regions', 'head_pat', 'cheek_pinch', 'greet_on_resume'].some((k) => changed.includes(k))) effects.push({ kind: 'touch' });
  if (changedLive('appearance').length > 0) effects.push({ kind: 'appearance' });
  if (changed.includes('ui_language')) effects.push({ kind: 'language' });
  if (changed.includes('render_weather')) effects.push({ kind: 'weather' });
  if (changed.includes('sound_output_device')) effects.push({ kind: 'soundOutput' });
  const backend = changed.some((k) => rowByKey(k)?.restart === 'backend');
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
export const idsOfKeys = (keys: string[]) => ROWS.filter((r) => keys.includes(r.key)).map((r) => r.id);
