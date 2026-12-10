// config.json decoded: the keys the main process uses, with their defaults and error texts. Reading files is the caller's: `src/main/config.ts`.
import { i18n } from './i18n.ts';
import { isObject } from './json.ts';
import { DEFAULT_PLUGINS, isPluginId, type Plugins } from './plugins.ts';
import { canonicalProxyUrl, current, unsafeSshHost, validProxyUrl } from './settings.ts';

/** Paths under the home directory. */
export const IDS = {
  /** The bundle id, and on Windows the AppUserModelID. */
  appId: 'local.agenticcomplex.companion',
  companionSupportDir: 'Library/Application Support/local.agenticcomplex.companion',
  agentdStateDir: 'Library/Application Support/AgenticComplex/agentd',
  webLogsDir: 'Library/Logs/AgenticComplex',
} as const;

/** The external services config.json's `services` connects. */
export const SERVICE_IDS = ['tts', 'tts_api', 'tts_openai', 'motion', 'mocap', 'llm'] as const;
export type ServiceId = typeof SERVICE_IDS[number];
export const SERVICE_MODES = ['off', 'url', 'ssh', 'local'] as const;
export type ServiceMode = typeof SERVICE_MODES[number];

/** One entry of `services`, as config.json keeps it. */
export interface ServiceRecord {
  mode: ServiceMode;
  url: string;
  ssh_host: string;
  /** Run over ssh on `ssh_host` with `ensure`, `stop` or `status`; only under `ssh`. */
  start_script: string;
  /** argv run on this machine under `local`. */
  command: string[];
  /** `command`'s working directory; empty leaves it unset. */
  cwd: string;
}

const service = (url: string): ServiceRecord => ({ mode: 'off', url, ssh_host: '', start_script: '', command: [], cwd: '' });
export const SERVICE_DEFAULTS: Readonly<Record<ServiceId, ServiceRecord>> = {
  tts: service('http://127.0.0.1:9888'),
  tts_api: service('http://127.0.0.1:9880'),
  tts_openai: service('http://127.0.0.1:8880'),
  motion: service('http://127.0.0.1:48830'),
  mocap: service('http://127.0.0.1:48840'),
  llm: service('http://127.0.0.1:11434/v1'),
};

export const isServiceId = (v: unknown): v is ServiceId => SERVICE_IDS.includes(v as ServiceId);

const VOICE_SERVICES: readonly ServiceId[] = ['tts', 'tts_api', 'tts_openai'];
const VOICE_SERVICE: Readonly<Record<VoiceProvider, ServiceId | null>> = { gsv_cpp: null, gsv_api: 'tts_api', openai_speech: 'tts_openai', gsv_remote: 'tts' };
/** Whether service `id` is in use: of the voice records only the one `provider` speaks through is. */
export const serviceInUse = (id: ServiceId, provider: VoiceProvider): boolean => !VOICE_SERVICES.includes(id) || VOICE_SERVICE[provider] === id;

/** The port written in `url`; null when there is none or it does not parse. */
export function servicePort(url: string): number | null {
  const port = URL.parse(url)?.port ?? '';
  return port === '' ? null : Number(port);
}

/** Whether `url` names this machine. */
export function loopbackURL(url: string): boolean {
  const host = URL.parse(url)?.hostname;
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
}

/** Whether `url` names this machine, a `.local` mDNS host, an RFC1918 LAN IPv4 address, or a Tailscale CGNAT IPv4 address. */
export function localNetworkURL(url: string): boolean {
  if (loopbackURL(url)) return true;
  const host = URL.parse(url)?.hostname?.replace(/\.$/, '').toLowerCase();
  if (!host) return false;
  if (host.endsWith('.local')) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const octets = m.slice(1).map(Number);
  if (octets.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = octets as [number, number, number, number];
  return a === 10
    || a === 127
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127);
}

/** A `services` record that does not hold: `field` is the record key at fault, `message` the text shown. */
export class ServiceRecordError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(message);
    this.field = field;
  }
}

/** `storedServiceRecord`, and a model or voice address over http only to this machine or the local network: the rule for a
 *  record saved or launched. Throws `ServiceRecordError`. */
export function serviceRecord(id: ServiceId, v: unknown, warnings: string[] = []): ServiceRecord {
  const r = storedServiceRecord(id, v, warnings);
  // A model or voice key and the text travel in the clear over http: loopback, LAN (RFC1918 / Tailscale) and .local only.
  if (r.mode !== 'off' && (id === 'llm' || (r.mode === 'url' && VOICE_SERVICES.includes(id))) && URL.parse(r.url)?.protocol === 'http:'
    && !localNetworkURL(r.url)) throw new ServiceRecordError('url', i18n.t('appCommon:config.service.needsHttps', { id }));
  return r;
}

/** `v` as a record of service `id`, without the https rule, so the editor shows a stored one that breaks it; an absent field is
 *  its default, a field of the wrong type too, with a line in `warnings`. Throws `ServiceRecordError`. */
export function storedServiceRecord(id: ServiceId, v: unknown, warnings: string[] = []): ServiceRecord {
  if (!isObject(v)) throw new ServiceRecordError('', i18n.t('appCommon:config.service.notObject', { id }));
  const field = <T>(key: keyof ServiceRecord, ok: (x: unknown) => x is T): T => {
    if (!Object.hasOwn(v, key)) return SERVICE_DEFAULTS[id][key] as T;
    if (ok(v[key])) return v[key];
    warnings.push(`服务 ${id} 的 ${key} 类型错误，用默认值`);
    return SERVICE_DEFAULTS[id][key] as T;
  };
  const isString = (x: unknown): x is string => typeof x === 'string';
  const r: ServiceRecord = {
    mode: field('mode', (x): x is ServiceMode => SERVICE_MODES.includes(x as ServiceMode)),
    url: field('url', isString), ssh_host: field('ssh_host', isString), start_script: field('start_script', isString),
    command: field('command', (x): x is string[] => Array.isArray(x) && x.every(isString)), cwd: field('cwd', isString),
  };
  if (r.mode === 'off') return r;
  const url = URL.parse(r.url);
  // As agentd's parse_args: it exits at each start on an address it refuses. URL.parse drops the blanks r.url would keep.
  if (url === null || !['http:', 'https:'].includes(url.protocol) || url.username !== '' || url.password !== '' || url.search !== ''
    || url.hash !== '' || r.url !== r.url.trim()) {
    throw new ServiceRecordError('url', i18n.t('appCommon:config.service.badUrl', { id }));
  }
  if (r.mode === 'url') return r;
  if (!loopbackURL(r.url) || servicePort(r.url) === null) throw new ServiceRecordError('url', i18n.t('appCommon:config.service.needsLocal', { id }));
  if (r.mode === 'ssh' && (r.ssh_host === '' || unsafeSshHost(r.ssh_host))) {
    throw new ServiceRecordError('ssh_host', i18n.t('appCommon:config.service.badSsh', { id }));
  }
  if (r.mode === 'local' && (r.command.length === 0 || r.command[0] === '')) throw new ServiceRecordError('command', i18n.t('appCommon:config.service.noCommand', { id }));
  return r;
}

/** A record that does not hold is its default, with a line in `warnings`. */
const services = (warnings: string[]): Check<Record<ServiceId, ServiceRecord>> => (v, path) => {
  if (!isObject(v)) throw typeError(path);
  return Object.fromEntries(SERVICE_IDS.map((id) => {
    if (!Object.hasOwn(v, id)) return [id, SERVICE_DEFAULTS[id]];
    try {
      return [id, serviceRecord(id, v[id], warnings)];
    } catch (e) {
      if (!(e instanceof ServiceRecordError)) throw e;
      warnings.push(`${e.message}，用默认值`);
      return [id, SERVICE_DEFAULTS[id]];
    }
  })) as Record<ServiceId, ServiceRecord>;
};

/** The platform a caller passes in. */
export type ShellPlatform = 'mac' | 'windows';

export class ConfigError extends Error {}

/** A character library that does not validate; `reason` is CharacterAssets' code, e.g. `unsupported_catalog_schema`. */
export class CatalogError extends Error {}

/** The companion.log line for a launch config that failed. */
export function configLogLine(error: unknown): string {
  return `ERROR config ${error instanceof Error ? error.message : String(error)}`;
}

export interface AvatarCharacter {
  id: string;
  name: string;
  avatarApp: string;
  avatarArgs: string[];
  /** false for a text-only package; absent for a `characters` entry, which always has a player. */
  renderEnabled?: boolean;
}

/** What the main process read from a character library's `current.json` and its packages' `character.json`. */
export interface Catalog {
  /** `renderEnabled` on Windows also needs the bundle entry's `vulkan_frame`. */
  characters: { id: string; name: string; renderEnabled: boolean }[];
  /** null only for a library without characters. */
  defaultCharacterID: string | null;
  damagedCharacters?: string[];
  damagedDefault?: string;
}

export interface ConfigContext {
  supportDir: string;
  agentdStateDir: string;
  /** Reads the library at `path`; null when the file does not exist. Throws when it cannot be read. */
  catalog(path: string): Catalog | null;
  /** Absent is macOS. */
  platform?: ShellPlatform;
}

export interface Config {
  characters: AvatarCharacter[];
  characterCatalog: string | null;
  damagedCharacters?: string[];
  damagedStartup?: string;
  /** Id of the selected entry in `characters`; empty when a catalog has no characters. */
  character: string;
  avatarApp: string;
  avatarExecutable: string | null;
  agentdDir: string;
  python: string;
  /** The agentd component's `launcher` entrypoint; null without a composition lock. */
  agentdLauncher: string | null;
  harnessSites: Record<string, string>;
  /** `voice.gsv`'s gsv.cpp server and text sidecar script; '' without that component. */
  gsvServer: string;
  gsvSidecarScript: string;
  missingComponents: Record<string, string>;
  characterLibraryMissing: string[];
  agentdPort: number;
  supportDir: string;
  interactionPreset: string;
  /** `plugins`, each id it leaves out at the registry's default. */
  plugins: Plugins;
  sharePageText: boolean;
  shareWindowText: boolean;
  shareTypedText: boolean;
  shareActions: boolean;
  shareAgentSessions: boolean;
  shareScreenshots: boolean;
  redactSensitive: boolean;
  proactiveSpeech: boolean;
  /** agentd's HTTP(S) proxy (agentd.ts agentdEnv); '' leaves the inherited environment. */
  proxyUrl: string;
  mute: boolean;
  /** agentd's `--voice-volume`: her speech volume for every character, 0 to 1. */
  voiceVolume: number;
  /** agentd's `--voice-provider`, the TTS engine every character speaks through. */
  voiceProvider: VoiceProvider;
  /** The base model the built-in engine runs every voice on: v5turbo (4 steps) or v5dev (32 steps). */
  gsvVariant: GsvVariant;
  agentdStateDir: string;
  /** `services`, each id it leaves out at its default. */
  services: Record<ServiceId, ServiceRecord>;
  devResources: string | null;
  /** agentd's `--component-index`; null leaves the launch's default. */
  componentsIndex: string | null;
  /** The keys read at their defaults because their values did not hold, and a library that could not be read. */
  warnings: string[];
}

type Check<T> = (v: unknown, path: string) => T;
type JsonObject = Record<string, unknown>;

const typeError = (path: string) => new ConfigError(i18n.t('appCommon:config.typeError', { path }));

const str: Check<string> = (v, path) => { if (typeof v !== 'string') throw typeError(path); return v; };
const bool: Check<boolean> = (v, path) => { if (typeof v !== 'boolean') throw typeError(path); return v; };
const int: Check<number> = (v, path) => { if (typeof v !== 'number' || !Number.isInteger(v)) throw typeError(path); return v; };
const num: Check<number> = (v, path) => { if (typeof v !== 'number') throw typeError(path); return v; };
const strings: Check<string[]> = (v, path) => {
  if (!Array.isArray(v)) throw typeError(path);
  return v.map((x, i) => str(x, `${path}.Index ${i}`));
};
const stringMap: Check<Record<string, string>> = (v, path) => {
  if (!isObject(v)) throw typeError(path);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, str(x, `${path}.${k}`)]));
};
/** As agentd's `--component-index`: https, or http to this machine; a host, and no user information, query or fragment. */
const indexUrl: Check<string> = (v, path) => {
  const url = URL.parse(str(v, path));
  if (url === null || !['http:', 'https:'].includes(url.protocol) || url.hostname === '' || url.username !== '' || url.password !== ''
    || url.search !== '' || url.hash !== '') throw new ConfigError(i18n.t('appCommon:config.notHttp', { path }));
  if (url.protocol === 'http:' && !loopbackURL(url.href)) throw new ConfigError(i18n.t('appCommon:config.notHttps', { path }));
  return v as string;
};
const VOICE_PROVIDERS = ['gsv_cpp', 'gsv_api', 'openai_speech', 'gsv_remote'] as const;
export type VoiceProvider = typeof VOICE_PROVIDERS[number];
const voiceProvider: Check<VoiceProvider> = (v, path) => {
  if (!VOICE_PROVIDERS.includes(str(v, path) as VoiceProvider)) {
    throw new ConfigError(i18n.t('appCommon:config.voiceProvider', { path }));
  }
  return v as VoiceProvider;
};
const GSV_VARIANTS = ['v5turbo', 'v5dev'] as const;
export type GsvVariant = typeof GSV_VARIANTS[number];
const gsvVariant: Check<GsvVariant> = (v, path) => {
  if (!GSV_VARIANTS.includes(str(v, path) as GsvVariant)) throw new ConfigError(i18n.t('appCommon:config.gsvVariant', { path }));
  return v as GsvVariant;
};
const plugins: Check<Plugins> = (v, path) => {
  if (!isObject(v)) throw typeError(path);
  return {
    ...DEFAULT_PLUGINS,
    ...Object.fromEntries(Object.entries(v).filter(([id]) => isPluginId(id)).map(([id, on]) => [id, bool(on, `${path}.${id}`)])),
  };
};

/** Absent is 缺少字段, null or another type is 类型错误. */
function required<T>(o: JsonObject, key: string, check: Check<T>, path = key): T {
  if (!Object.hasOwn(o, key)) throw new ConfigError(i18n.t('appCommon:config.missingField', { key }));
  return check(o[key], path);
}

/** Absent or null is undefined; a value that does not hold is undefined too, with a line in `warnings`. */
function optional<T>(o: JsonObject, key: string, check: Check<T>, warnings: string[], path = key): T | undefined {
  if (!Object.hasOwn(o, key) || o[key] === null) return undefined;
  try {
    return check(o[key], path);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    warnings.push(`${e.message}，用默认值`);
    return undefined;
  }
}

function avatarCharacter(v: unknown, path: string, warnings: string[]): AvatarCharacter {
  if (!isObject(v)) throw typeError(path);
  return {
    id: required(v, 'id', str, `${path}.id`),
    name: required(v, 'name', str, `${path}.name`),
    avatarApp: required(v, 'avatar_app', str, `${path}.avatar_app`),
    avatarArgs: optional(v, 'avatar_args', strings, warnings, `${path}.avatar_args`) ?? [],
  };
}

/** settings.ts defaults by config key. */
const DEFAULTS = current({}, null).values;

/** Decodes config.json text; throws `ConfigError` only when it is no JSON object or lacks a key agentd cannot start without. */
export function parseConfig(text: string, ctx: ConfigContext): Config {
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch {
    throw new ConfigError(i18n.t('appCommon:config.badJson'));
  }
  if (!isObject(o)) throw typeError('');
  const warnings: string[] = [];
  const characterCatalog = optional(o, 'character_catalog', str, warnings) ?? null;
  let characters = optional(o, 'characters', (v, path) => {
    if (!Array.isArray(v)) throw typeError(path);
    return v.map((x, i) => avatarCharacter(x, `${path}.Index ${i}`, warnings));
  }, warnings) ?? [];
  const avatarAppKey = optional(o, 'avatar_app', str, warnings);
  let catalogDefault: string | null = null;
  let damagedCharacters: string[] | undefined;
  let damagedDefault: string | undefined;
  if (characterCatalog !== null) {
    let loaded: Catalog | null = null, reason = '不存在';
    try {
      loaded = ctx.catalog(characterCatalog);
    } catch (e) {
      reason = e instanceof Error ? e.message : String(e);
    }
    if (loaded === null) {
      warnings.push(`角色目录读不了，没有角色：${characterCatalog}：${reason}`);
      loaded = { characters: [], defaultCharacterID: null };
    }
    // Both renderers find every character's package through the catalog.
    const catalogPath = characterCatalog;
    const launches = loaded.characters.map((c) => ({ args: ['--character-catalog', catalogPath], renderEnabled: c.renderEnabled }));
    // Text-only characters start no renderer, so a library of only them needs no host.
    const host = avatarAppKey ?? characters[0]?.avatarApp;
    if (host === undefined && launches.some((l) => l.renderEnabled)) throw new ConfigError(i18n.t('appCommon:config.catalogNeedsHost'));
    characters = loaded.characters.map((c, i) => ({ id: c.id, name: c.name, avatarApp: host ?? '',
      avatarArgs: launches[i]!.args, renderEnabled: launches[i]!.renderEnabled }));
    catalogDefault = loaded.defaultCharacterID;
    damagedCharacters = loaded.damagedCharacters;
    damagedDefault = loaded.damagedDefault;
  }
  const requested = optional(o, 'character', str, warnings);
  const damagedStartup = requested !== undefined && damagedCharacters?.includes(requested) ? requested :
    requested !== undefined && characters.some((c) => c.id === requested) ? undefined : damagedDefault;
  const chosen = (requested !== undefined ? characters.find((c) => c.id === requested) : undefined)
    ?? (catalogDefault !== null ? characters.find((c) => c.id === catalogDefault) : undefined)
    ?? characters[0];
  // Without characters no avatar starts until a character package is imported.
  const character = chosen?.id ?? '';
  const avatarApp = chosen?.avatarApp ?? avatarAppKey ?? '';
  const avatarExecutable = optional(o, 'avatar_executable', str, warnings) ?? null;
  const agentdDir = required(o, 'agentd_dir', str);
  const python = required(o, 'python', str);
  const agentdLauncher = optional(o, 'agentd_launcher', str, warnings) ?? null;
  const harnessSites = optional(o, 'harness_sites', stringMap, warnings) ?? {};
  const gsvServer = optional(o, 'gsv_server', str, warnings) ?? '';
  const gsvSidecarScript = optional(o, 'gsv_sidecar_script', str, warnings) ?? '';
  const missingComponents = optional(o, 'missing_components', stringMap, warnings) ?? {};
  // A character_catalog that loaded is a library, also one the user set after the launch that wrote character_library_missing.
  const characterLibraryMissing = characterCatalog === null ? optional(o, 'character_library_missing', strings, warnings) ?? [] : [];
  const agentdPort = required(o, 'agentd_port', int);
  const supportDir = optional(o, 'support_dir', str, warnings) ?? ctx.supportDir;
  const live = agentdLive(o, warnings);
  const interactionPreset = live.interaction_preset;
  const pluginsOn = optional(o, 'plugins', plugins, warnings) ?? DEFAULT_PLUGINS;
  const sharePageText = live.share_page_text;
  const shareWindowText = live.share_window_text;
  const shareTypedText = live.share_typed_text;
  const shareActions = optional(o, 'share_actions', bool, warnings) ?? DEFAULTS.share_actions as boolean;
  const shareAgentSessions = live.share_agent_sessions;
  const shareScreenshots = live.share_screenshots;
  const redactSensitive = live.redact_sensitive;
  const proactiveSpeech = live.proactive_speech;
  const proxy = optional(o, 'proxy_url', str, warnings) ?? '';
  const proxyUrl = validProxyUrl(proxy) ? canonicalProxyUrl(proxy) : '';
  const mute = live.mute;
  const voiceVolume = live.voice_volume;
  const voiceProviderOn = optional(o, 'voice_provider', voiceProvider, warnings) ?? DEFAULTS.voice_provider as VoiceProvider;
  const gsvVariantOn = optional(o, 'gsv_variant', gsvVariant, warnings) ?? DEFAULTS.gsv_variant as GsvVariant;
  const agentdStateDir = optional(o, 'agentd_state_dir', str, warnings) ?? ctx.agentdStateDir;
  const servicesOn = optional(o, 'services', services(warnings), warnings) ?? SERVICE_DEFAULTS;
  const devResources = optional(o, 'dev_resources', str, warnings) ?? null;
  const componentsIndex = optional(o, 'components_index', indexUrl, warnings) ?? null;
  return {
    characters, characterCatalog, character, avatarApp, avatarExecutable, agentdDir, python, agentdLauncher, harnessSites, gsvServer, gsvSidecarScript,
    ...(damagedCharacters !== undefined && { damagedCharacters }),
    ...(damagedStartup !== undefined && { damagedStartup }),
    missingComponents, characterLibraryMissing, agentdPort, supportDir, interactionPreset, plugins: pluginsOn,
    sharePageText, shareWindowText, shareTypedText, shareActions, shareAgentSessions, shareScreenshots, redactSensitive, proactiveSpeech,
    proxyUrl, mute, voiceVolume, voiceProvider: voiceProviderOn, gsvVariant: gsvVariantOn, agentdStateDir, services: servicesOn, devResources, componentsIndex, warnings,
  };
}

/** The agentd settings it launches with (agentd.ts agentdArguments) and takes live (`PUT /settings/live`), from config.json's
 *  top level; a value of the wrong type is its default, with a line in `warnings`. */
export function agentdLive(o: JsonObject, warnings: string[] = []) {
  const flag = (key: string) => optional(o, key, bool, warnings) ?? DEFAULTS[key] as boolean;
  const preset = optional(o, 'interaction_preset', str, warnings);
  const volume = optional(o, 'voice_volume', num, warnings);
  return {
    mute: flag('mute'),
    proactive_speech: flag('proactive_speech'),
    // An unknown preset is the table's default, as current() reads it.
    interaction_preset: String(current(preset === undefined ? {} : { interaction_preset: preset }, null).values.interaction_preset),
    redact_sensitive: flag('redact_sensitive'),
    share_page_text: flag('share_page_text'),
    share_window_text: flag('share_window_text'),
    share_typed_text: flag('share_typed_text'),
    share_agent_sessions: flag('share_agent_sessions'),
    share_screenshots: flag('share_screenshots'),
    // A number outside the slider's range is the table's default, as current() reads it.
    voice_volume: Number(current(volume === undefined ? {} : { voice_volume: volume }, null).values.voice_volume),
  };
}

/** The first of `ids` in a raw `missing_components` object; `undefined` when none match or `missing` is not an object. */
export function firstMissingFrom(missing: unknown, ids = ['agentd', 'runtime.python']): string | undefined {
  return isObject(missing) ? ids.find((id) => Object.hasOwn(missing, id)) : undefined;
}

/** The first of `ids` in `missing_components`; the default is what running agentd's Python scripts needs. */
export function firstMissingComponent(config: Config, ids = ['agentd', 'runtime.python']): string | undefined {
  return firstMissingFrom(config.missingComponents, ids);
}

/** The agentd the supervisor starts: the dev directory's with `dev_resources`, else `agentd_dir`. */
export function launchAgentdDir(config: Config): string {
  return config.devResources === null ? config.agentdDir : `${config.devResources}/runtime/agentd`;
}

/**
 * agentd's `--component-store` and where the shell looks for installed components: `components` beside a state dir named
 * `agentd` or `agentd-<id>` (for the app's own that is agentd's default, `local_support_dir(state_dir)/components`), else inside it,
 * as agentd's start-up clean-up deletes every folder of the store its list does not name.
 */
export function componentStoreDir(agentdStateDir: string, platform: ShellPlatform): string {
  const separators = platform === 'windows' ? /[\\/]/ : /\//;
  const parts = agentdStateDir.split(separators);
  while (parts.length > 1 && parts.at(-1) === '') parts.pop();
  const sep = platform === 'windows' ? '\\' : '/';
  const name = parts.at(-1)!;
  return [...(name === 'agentd' || name.startsWith('agentd-') ? parts.slice(0, -1) : parts), 'components'].join(sep);
}

/** Instances on another support dir (the automated tests) must not look like the installed app in the menu bar. */
export function statusTitle(supportDir: string, defaultSupportDir: string): string {
  return supportDir === defaultSupportDir ? 'Agentic Complex' : `Agentic Complex·${i18n.t('appCommon:test')}`;
}

/** The directory of the web pages' `ui.log`: the installed app's under ~/Library/Logs, any other support dir's `logs`. */
export function webLogsDir(supportDir: string, defaultSupportDir: string, defaultWebLogsDir: string): string {
  return supportDir === defaultSupportDir ? defaultWebLogsDir : `${supportDir}/logs`;
}

/** `state.json`'s `last_character` when the library still has it, else the configured character. */
export function launchCharacter(config: Config, last: string | undefined): string {
  return last !== undefined && config.characters.some((c) => c.id === last) ? last : config.character;
}

/** The exact startup preference, including an installed package currently too damaged for the shell roster. */
export function startupCharacter(config: Config, last: string | undefined): string {
  if (last !== undefined && (config.characters.some((c) => c.id === last) || config.damagedCharacters?.includes(last))) return last;
  return config.damagedStartup ?? config.character;
}

/** A catalog entry's package file: `packages/<id>/<version>.acchar`, `-2`, `-3` … after the version for a re-import. */
const PACKAGE_FILE = /^packages\/([a-z0-9_]+)\/([0-9]+\.[0-9]+\.[0-9]+)(?:-(?:[2-9]|[1-9][0-9]+))?\.acchar$/;

/** A `endfield-character-library/v2` catalog's entries `{id, version, package}`. */
export function catalogDocumentFromObject(doc: unknown):
  { entries: { id: string; version: string; package: string }[]; defaultCharacter: string | null } {
  if (!isObject(doc) || doc.schema !== 'endfield-character-library/v2' || !Array.isArray(doc.characters)) {
    throw new CatalogError('unsupported_catalog_schema');
  }
  // A bad or repeated entry is skipped; the first of an id wins.
  const kept = new Map<string, { id: string; version: string; package: string }>();
  for (const e of doc.characters) {
    const m = isObject(e) && typeof e.package === 'string' ? PACKAGE_FILE.exec(e.package) : null;
    if (m !== null && isObject(e) && m[1] === e.id && m[2] === e.version && !kept.has(m[1]!)) {
      kept.set(m[1]!, { id: m[1]!, version: m[2]!, package: m[0] });
    }
  }
  const entries = [...kept.values()];
  const named = doc.default_character;
  const defaultCharacter = typeof named === 'string' && kept.has(named) ? named : (entries[0]?.id ?? null);
  return { entries, defaultCharacter };
}

/**
 * A package's `character.json`: its id must be the library entry's; the name is `display.name` zh-Hans, else the first;
 * `nativeBundle` is `components.render.native_bundle.file` (relative to the package), null when it has none.
 */
/** Character definition decoded from an already-parsed object. */
export function characterDefinitionFromObject(def: unknown, entryID: string):
  { id: string; name: string; renderEnabled: boolean; nativeBundle: string | null } {
  if (!isObject(def) || def.id !== entryID) throw new CatalogError('catalog_character_identity_mismatch');
  const names = isObject(def.display) && isObject(def.display.name) ? def.display.name : {};
  const zh = names['zh-Hans'];
  const first = Object.keys(names).sort()[0];
  const name = typeof zh === 'string' ? zh : first !== undefined && typeof names[first] === 'string' ? names[first] : entryID;
  const components = isObject(def.components) ? def.components : {};
  const bundle = isObject(components.render) && isObject(components.render.native_bundle) ? components.render.native_bundle.file : undefined;
  return { id: entryID, name, renderEnabled: components.render !== undefined && components.render !== null,
    nativeBundle: typeof bundle === 'string' ? bundle : null };
}

/** A package's single-character native bundle: its entry's `vulkan_frame` file (relative to the bundle), null without one. */
export function parseVulkanFrame(text: string, entryID: string): string | null {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new ConfigError(i18n.t('appCommon:config.badJson'));
  }
  const entries = isObject(doc) && Array.isArray(doc.characters) ? doc.characters : [];
  const entry: unknown = entries.length === 1 ? entries[0] : undefined;
  if (!isObject(entry) || entry.id !== entryID) throw new CatalogError('native_character_identity_mismatch');
  if (entry.vulkan_frame === undefined) return null;
  if (!isObject(entry.vulkan_frame) || typeof entry.vulkan_frame.file !== 'string') throw new CatalogError('invalid_reference');
  return entry.vulkan_frame.file;
}
