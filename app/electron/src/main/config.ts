// Finds and reads config.json and the character library it names; the decoding is src/common/config.ts.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  type Catalog, CatalogError, characterDefinitionFromObject, type Config, ConfigError, parseConfig, parseVulkanFrame,
  type ShellPlatform,
} from '../common/config.ts';
import { containedPath, ownedDefinition, readCatalogDocument, readCatalogEntry } from './catalog.ts';
import { defaultDirs, shellPlatform } from './platform/index.ts';

export const DEFAULT_SUPPORT_DIR = defaultDirs().supportDir;
/** Shared with the browser extension's native host. */
export const DEFAULT_AGENTD_STATE_DIR = defaultDirs().agentdStateDir;
export const DEFAULT_WEB_LOGS_DIR = defaultDirs().webLogsDir;

/** The value after `--config`, else the installed app's `<support dir>/config.json`. */
export function configPathFromArgs(argv: readonly string[]): string {
  const i = argv.indexOf('--config');
  return i >= 0 && i + 1 < argv.length ? argv[i + 1]! : join(DEFAULT_SUPPORT_DIR, 'config.json');
}

/** The seconds after `--quit-after` (1–600) for a test run that quits by itself, else null. */
export function quitAfterFromArgs(argv: readonly string[]): number | null {
  const i = argv.indexOf('--quit-after');
  const seconds = i >= 0 && i + 1 < argv.length && /^\d+$/.test(argv[i + 1]!) ? Number(argv[i + 1]) : NaN;
  return seconds >= 1 && seconds <= 600 ? seconds : null;
}

/**
 * The support dir the config.json at `configPath` runs with, for the instance lock and the runtime config alike: its
 * `support_dir`, also when it does not load; without one, `fallback`.
 */
export function supportDirOf(configPath: string, fallback: string): string {
  try {
    const raw: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
    const value = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>).support_dir : undefined;
    if (typeof value === 'string') return value;
  } catch { /* falls back */ }
  return fallback;
}

/**
 * A library's packages as far as the shell needs them: ids, names and whether the renderer has anything to show; on Windows
 * also the character directory efw reads, as agentd's Package walks to it: `current.json` entry → `character.json` →
 * `components.render.native_bundle` → the bundle entry's `vulkan_frame` → the directory holding its `vulkan/`.
 */
export function readCatalog(path: string, platform: ShellPlatform): Catalog | null {
  if (!existsSync(path)) return null;
  const doc = readCatalogDocument(path);
  const damagedCharacters: string[] = [];
  const characters = doc.entries.flatMap((entry) => {
    try {
      const { pkgDir, json } = readCatalogEntry(doc.root, entry, {
        onNonObject: () => new CatalogError('catalog_character_identity_mismatch'),
      });
      const { id, name, renderEnabled, nativeBundle } = characterDefinitionFromObject(json, entry.id);
      if (platform !== 'windows' || !renderEnabled) return [{ id, name, renderEnabled }];
      if (nativeBundle === null) throw new CatalogError('missing_base_component');
      const bundle = containedPath(pkgDir, nativeBundle);
      if (!existsSync(bundle)) throw new CatalogError('missing_or_escaping_file');
      const frame = parseVulkanFrame(readFileSync(bundle, 'utf8'), id);
      // efw checks the frame table itself (exit 78), so a missing one fails only this character's renderer.
      return [{ id, name, renderEnabled, vulkanPackage: frame === null ? null : dirname(dirname(containedPath(pkgDir, join(dirname(nativeBundle), frame)))) }];
    } catch (e) {
      if (!(e instanceof CatalogError || e instanceof ConfigError) || !ownedDefinition(doc.root, entry)) throw e;
      // Keep the host and its recovery tools reachable when one owned package cannot start.
      damagedCharacters.push(entry.id);
      return [];
    }
  });
  return { characters, defaultCharacterID: characters.some((c) => c.id === doc.defaultCharacter) ? doc.defaultCharacter : characters[0]?.id ?? null,
    ...(damagedCharacters.length > 0 && { damagedCharacters }),
    ...(doc.defaultCharacter !== null && damagedCharacters.includes(doc.defaultCharacter) && { damagedDefault: doc.defaultCharacter }),
  };
}

export function loadConfig(path: string, platform: ShellPlatform = shellPlatform()): Config {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new ConfigError(`找不到配置文件 ${path}`);
  }
  try {
    return parseConfig(text, { supportDir: DEFAULT_SUPPORT_DIR, agentdStateDir: DEFAULT_AGENTD_STATE_DIR,
      catalog: (p) => readCatalog(p, platform), platform });
  } catch (e) {
    // A library file that cannot be read.
    if (e instanceof ConfigError) throw e;
    throw new ConfigError(e instanceof Error ? e.message : String(e));
  }
}
