// config.json decoded: the keys the main process uses, with their defaults and error texts. Reading files is the caller's: `src/main/config.ts`.
import {
  SERVICE_IDS, SERVICE_MODES, type ServiceId, type ServiceMode, type ServiceRecord, type ShellPlatform,
} from '../../../../protocol/ui-bridge/shell.mts';
import { isLoopback, serviceProblem, urlProblem, VOICES } from '../../../../protocol/ui-bridge/services.mts';
import { SERVICE_COMPONENT } from '../../../../protocol/ui-bridge/components.mts';
import type { CharacterGender } from './character.ts';
import { i18n } from './i18n.ts';
import { isObject, oneOf } from './json.ts';
import { DEFAULT_PLUGINS, isPluginId, type Plugins } from './plugins.ts';
import { current } from './settings.ts';
import { SERVICES, type SettingOption, SETTINGS } from '../../../../protocol/settings/settings.generated.mts';
import { errorText } from '../../../../protocol/ui-bridge/values.mts';

/** Paths under the home directory. */
export const IDS = {
  /** The bundle id, and on Windows the AppUserModelID. */
  appId: 'local.agenticcomplex.companion',
  companionSupportDir: 'Library/Application Support/local.agenticcomplex.companion',
  agentdStateDir: 'Library/Application Support/AgenticComplex/agentd',
  webLogsDir: 'Library/Logs/AgenticComplex',
} as const;

export const SERVICE_DEFAULTS = Object.fromEntries(SERVICES.map(({ id, mode, url }) => [id, { mode, url, command: [], cwd: '' }])) as unknown as
  Readonly<Record<ServiceId, ServiceRecord>>;

export const isServiceId = (v: unknown): v is ServiceId => SERVICE_IDS.includes(v as ServiceId);

/** A service a voice engine speaks through; agentd reads its record again without a restart. */
export const isVoice = (id: ServiceId): id is Extract<ServiceId, `tts_${string}`> => id.startsWith('tts_');

/** Whether service `id` is in use: of the voice records only the one `provider` speaks through is. */
export const serviceInUse = (id: ServiceId, provider: string): boolean =>
  Object.values(VOICES).every((v) => v.service !== id || v.provider === provider);

/** Whether an agentd that runs with `running` sends to an address that `saved` turned off, moved or left for another service. */
export const leavesService = (running: Config, saved: Config): boolean => SERVICE_IDS.some((id) => {
  const [had, has] = [running, saved].map((c) => (serviceInUse(id, c.voiceProvider) && !['off', 'app'].includes(c.services[id].mode) ? c.services[id].url : null));
  return had !== null && had !== has;
});

/** The port written in `url`; null when there is none or it does not parse. */
export function servicePort(url: string): number | null {
  const port = URL.parse(url)?.port ?? '';
  return port === '' ? null : Number(port);
}

/** A `services` record that does not hold: `field` is the record key at fault, `message` the text shown. */
export class ServiceRecordError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(message);
    this.field = field;
  }
}

/** `storedServiceRecord`, and an address over http only to this machine or the local network: the rule for a
 *  record saved or launched. Throws `ServiceRecordError`. */
export function serviceRecord(id: ServiceId, v: unknown, warnings: string[] = []): ServiceRecord {
  const r = storedServiceRecord(id, v, warnings);
  if (serviceProblem(r)) throw new ServiceRecordError('url', i18n.t('appCommon:config.service.https'));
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
    // An earlier version's tunnel: the address stays, and whoever keeps the forward open still reaches it.
    mode: v.mode === 'ssh' ? 'url' : field('mode', (x): x is ServiceMode => SERVICE_MODES.includes(x as ServiceMode) && (x !== 'app' || Object.hasOwn(SERVICE_COMPONENT, id))),
    url: field('url', isString),
    command: field('command', (x): x is string[] => Array.isArray(x) && x.every(isString)), cwd: field('cwd', isString),
  };
  const problem = serviceProblem(r);
  if (problem && problem[1] !== 'https') throw new ServiceRecordError(problem[0], i18n.t(`appCommon:config.service.${problem[1]}`));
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
      warnings.push(`services.${id}：${e.message}，用默认值`);
      return [id, SERVICE_DEFAULTS[id]];
    }
  })) as Record<ServiceId, ServiceRecord>;
};

export class ConfigError extends Error {}

/** A character library that does not validate; `reason` is CharacterAssets' code, e.g. `unsupported_catalog_schema`. */
export class CatalogError extends Error {}

interface AvatarCharacter {
  id: string;
  name: string;
  avatarApp: string;
  avatarArgs: string[];
  gender?: CharacterGender | undefined;
  /** false for a character without a picture; absent for a `characters` entry, which always has a player, and until agentd says it
   *  of a library an earlier release wrote. */
  renderEnabled?: boolean | undefined;
}

/** A row of a character library's `current.json` (character_library.py `Package.row`). */
export interface CatalogEntry {
  id: string;
  version: string;
  /** The package file, relative to the library: `packages/<id>/<version>[-N].acchar`. */
  package: string;
  /** Her id in a row an earlier release wrote, which has none of the fields below either. */
  name: string;
  gender: CharacterGender | undefined;
  render: boolean | undefined;
  vulkan_frame: boolean | undefined;
  /** The character who wears it as a look; undefined for a character. */
  worn_by: string | undefined;
}

/** A model of the user's that the character `by` wears as a look: a package of its own, but no character. */
export interface WornModel { id: string; name: string; by: string }

/** What the main process read from a character library's `current.json`. */
export interface Catalog {
  characters: Pick<AvatarCharacter, 'id' | 'name' | 'gender' | 'renderEnabled'>[];
  worn: WornModel[];
  /** null only for a library without characters. */
  defaultCharacterID: string | null;
}

interface ConfigContext {
  supportDir: string;
  agentdStateDir: string;
  /** Reads the library at `path`; null when the file does not exist. Throws when it cannot be read. */
  catalog(path: string): Catalog | null;
  platform: ShellPlatform;
  /** A packaged app's parts (main/components.ts), in place of the ones a development config.json names. */
  paths?: ConfigPaths;
}

/** The programs a launch starts. */
export interface ConfigPaths {
  avatarExecutable: string | null;
  agentdDir: string;
  python: string;
  harnessSites: Record<string, string>;
  /** `voice.gsv`'s gsv.cpp server and text sidecar script; '' without that component. */
  gsvServer: string;
  gsvSidecarScript: string;
  /** `voice.breeze`'s breeze-server; '' without that component. */
  breezeServer: string;
}

export interface Config extends ConfigPaths {
  characters: AvatarCharacter[];
  worn: WornModel[];
  characterCatalog: string | null;
  /** Id of the selected entry in `characters`; empty when a catalog has no characters. */
  character: string;
  avatarApp: string;
  agentdPort: number;
  supportDir: string;
  /** `plugins`, each id it leaves out at the registry's default. */
  plugins: Plugins;
  shareScreenshots: boolean;
  /** The TTS engine every character speaks through. */
  voiceProvider: VoiceProvider;
  agentdStateDir: string;
  /** `services`, each id it leaves out at its default. */
  services: Record<ServiceId, ServiceRecord>;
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
const strings: Check<string[]> = (v, path) => {
  if (!Array.isArray(v)) throw typeError(path);
  return v.map((x, i) => str(x, `${path}.Index ${i}`));
};
const stringMap: Check<Record<string, string>> = (v, path) => {
  if (!isObject(v)) throw typeError(path);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, str(x, `${path}.${k}`)]));
};
/** As agentd's `--component-index`: https, or http to this machine. */
const indexUrl: Check<string> = (v, path) => {
  const text = str(v, path);
  if (urlProblem(text)) throw new ConfigError(i18n.t('appCommon:config.notHttp', { path }));
  const url = new URL(text);
  if (url.protocol === 'http:' && !isLoopback(url)) throw new ConfigError(i18n.t('appCommon:config.notHttps', { path }));
  return text;
};
type VoiceProvider = SettingOption<'voice_provider'>;
const voiceProvider: Check<VoiceProvider> = (v, path) => {
  const text = str(v, path), row = SETTINGS.find((s) => s.key === 'voice_provider')!;
  if (!('options' in row && oneOf(row.options, text))) throw new ConfigError(i18n.t('appCommon:config.voiceProvider', { path }));
  return text as VoiceProvider;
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
  // A packaged app starts its renderer by `paths`.
  const avatarAppKey = ctx.paths ? '' : optional(o, 'avatar_app', str, warnings);
  let loaded: Catalog = { characters: [], worn: [], defaultCharacterID: null };
  if (characterCatalog !== null) {
    let reason = '不存在', found: Catalog | null = null;
    try {
      found = ctx.catalog(characterCatalog);
    } catch (e) {
      reason = errorText(e);
    }
    if (found) loaded = found;
    else warnings.push(`角色目录读不了，没有角色：${characterCatalog}：${reason}`);
    // Text-only characters start no renderer, so a library of only them needs no host.
    const host = avatarAppKey ?? characters[0]?.avatarApp;
    if (host === undefined && loaded.characters.some((c) => c.renderEnabled)) throw new ConfigError(i18n.t('appCommon:config.catalogNeedsHost'));
    // Both renderers find every character's package through the catalog.
    characters = loaded.characters.map((c) => ({ ...c, avatarApp: host ?? '', avatarArgs: ['--character-catalog', characterCatalog] }));
  }
  const requested = optional(o, 'character', str, warnings);
  const byId = (id: string | null | undefined) => characters.find((c) => c.id === id);
  const chosen = byId(requested) ?? byId(loaded.defaultCharacterID) ?? characters[0];
  const defaults = current({}, null, ctx.platform).values;
  return {
    characters, worn: loaded.worn, characterCatalog,
    // Without characters no avatar starts until a character package is imported.
    character: chosen?.id ?? '',
    avatarApp: chosen?.avatarApp ?? avatarAppKey ?? '',
    ...(ctx.paths ?? {
      avatarExecutable: optional(o, 'avatar_executable', str, warnings) ?? null,
      agentdDir: required(o, 'agentd_dir', str),
      python: required(o, 'python', str),
      harnessSites: optional(o, 'harness_sites', stringMap, warnings) ?? {},
      gsvServer: optional(o, 'gsv_server', str, warnings) ?? '',
      gsvSidecarScript: optional(o, 'gsv_sidecar_script', str, warnings) ?? '',
      breezeServer: optional(o, 'breeze_server', str, warnings) ?? '',
    }),
    agentdPort: required(o, 'agentd_port', int),
    supportDir: optional(o, 'support_dir', str, warnings) ?? ctx.supportDir,
    plugins: optional(o, 'plugins', plugins, warnings) ?? DEFAULT_PLUGINS,
    shareScreenshots: optional(o, 'share_screenshots', bool, warnings) ?? defaults.share_screenshots as boolean,
    voiceProvider: optional(o, 'voice_provider', voiceProvider, warnings) ?? defaults.voice_provider as VoiceProvider,
    agentdStateDir: optional(o, 'agentd_state_dir', str, warnings) ?? ctx.agentdStateDir,
    services: optional(o, 'services', services(warnings), warnings) ?? SERVICE_DEFAULTS,
    componentsIndex: optional(o, 'components_index', indexUrl, warnings) ?? null,
    warnings,
  };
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

/** Who a launch starts as: `state.json`'s `last_character`, else the configured character, else one that is drawn; none of those
 *  whose package `failed` to load. */
export function launchCharacter(config: Config, last: string | undefined, failed: (id: string) => boolean = () => false): string {
  const loads = config.characters.filter((c) => !failed(c.id));
  return (loads.find((c) => c.id === last) ?? loads.find((c) => c.id === config.character) ?? loads.find((c) => c.renderEnabled !== false) ?? loads[0])?.id ?? '';
}

/** A catalog entry's package file: `packages/<id>/<version>.acchar`, `-2`, `-3` … after the version for a re-import. */
const PACKAGE_FILE = /^packages\/([a-z0-9_]+)\/([0-9]+\.[0-9]+\.[0-9]+)(?:-(?:[2-9]|[1-9][0-9]+))?\.acchar$/;

/** The rows of a `endfield-character-library/v2` catalog. */
export function catalogDocumentFromObject(doc: unknown): { entries: CatalogEntry[]; defaultCharacter: string | null } {
  if (!isObject(doc) || !Array.isArray(doc.characters)) {
    throw new CatalogError('unsupported_catalog_schema');
  }
  // A bad or repeated entry is skipped; the first of an id wins.
  const kept = new Map<string, CatalogEntry>();
  const flag = (v: unknown) => (typeof v === 'boolean' ? v : undefined);
  for (const e of doc.characters) {
    const m = isObject(e) && typeof e.package === 'string' ? PACKAGE_FILE.exec(e.package) : null;
    if (m !== null && isObject(e) && m[1] === e.id && m[2] === e.version && !kept.has(m[1]!)) {
      kept.set(m[1]!, { id: m[1]!, version: m[2]!, package: m[0], name: typeof e.name === 'string' ? e.name : m[1]!,
        gender: e.gender === 'female' || e.gender === 'male' ? e.gender : undefined, render: flag(e.render), vulkan_frame: flag(e.vulkan_frame),
        worn_by: typeof e.worn_by === 'string' ? e.worn_by : undefined });
    }
  }
  const entries = [...kept.values()];
  const named = doc.default_character;
  const defaultCharacter = typeof named === 'string' && kept.has(named) ? named : (entries.find((e) => e.worn_by === undefined)?.id ?? null);
  return { entries, defaultCharacter };
}
