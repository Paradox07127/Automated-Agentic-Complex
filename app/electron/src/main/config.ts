// Finds and reads config.json and the character library it names; the decoding is src/common/config.ts.
import { existsSync, readFileSync, watchFile } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { i18n } from '../common/i18n.ts';
import {
  type Catalog, CatalogError, characterDefinitionFromObject, type Config, ConfigError, type ConfigPaths, parseConfig, parseVulkanFrame,
} from '../common/config.ts';
import { configStore } from './config-store.ts';
import { readCatalogDocument, readCatalogEntry } from './catalog.ts';
import { appendLog } from './log.ts';
import { defaultDirs, shellPlatform, traits } from './platform/index.ts';
import { errorText } from '../../../../protocol/ui-bridge/values.mts';
import type { ShellPlatform } from '../../../../protocol/ui-bridge/shell.mts';

export const DEFAULT_SUPPORT_DIR = defaultDirs().supportDir;
/** Shared with the browser extension's native host. */
export const DEFAULT_AGENTD_STATE_DIR = defaultDirs().agentdStateDir;
export const DEFAULT_WEB_LOGS_DIR = defaultDirs().webLogsDir;

/** The value after `--config`, else the installed app's `<support dir>/config.json`. */
export function configPathFromArgs(argv: readonly string[]): string {
  const i = argv.indexOf('--config');
  return i >= 0 && i + 1 < argv.length ? resolve(argv[i + 1]!) : join(DEFAULT_SUPPORT_DIR, 'config.json');
}

/** The seconds after `--quit-after` (1–600) for a test run that quits by itself, else null. */
export function quitAfterFromArgs(argv: readonly string[]): number | null {
  const i = argv.indexOf('--quit-after');
  const seconds = i >= 0 && i + 1 < argv.length && /^\d+$/.test(argv[i + 1]!) ? Number(argv[i + 1]) : NaN;
  return seconds >= 1 && seconds <= 600 ? seconds : null;
}

/**
 * The support dir the config.json at `configPath` runs with, for the instance lock and the runtime config alike: its
 * `support_dir`, also when it does not load; without one, its own folder.
 */
export function supportDirOf(configPath: string): string {
  const value = configStore.read(configPath)?.support_dir;
  return typeof value === 'string' ? value : dirname(configPath);
}

/**
 * A library's packages as far as the shell needs them: ids, names and whether the renderer has anything to show, which on
 * Windows also needs the native bundle's entry to name a `vulkan_frame`, as efw reads it: `current.json` entry → the package's
 * `character.json` → `components.render.native_bundle` → the bundle entry's `vulkan_frame`.
 */
export function readCatalog(path: string, platform: ShellPlatform): Catalog | null {
  if (!existsSync(path)) return null;
  const doc = readCatalogDocument(path);
  const damagedCharacters: string[] = [];
  const characters = doc.entries.flatMap((entry) => {
    try {
      const { package: pkg, json } = readCatalogEntry(doc.root, entry);
      const { id, name, renderEnabled, nativeBundle } = characterDefinitionFromObject(json, entry.id);
      if (!traits(platform).rendererNeedsVulkanFrame || !renderEnabled) return [{ id, name, renderEnabled }];
      if (nativeBundle === null) throw new CatalogError('missing_base_component');
      // efw checks the frame table itself (exit 78), so a missing one fails only this character's renderer.
      return [{ id, name, renderEnabled: parseVulkanFrame(pkg.read(nativeBundle).toString('utf8'), id) !== null }];
    } catch {
      // Keep the host and its recovery tools reachable when one package cannot start.
      damagedCharacters.push(entry.id);
      return [];
    }
  });
  return { characters, defaultCharacterID: (characters.find((c) => c.id === doc.defaultCharacter) ?? characters.find((c) => c.renderEnabled) ?? characters[0])?.id ?? null,
    ...(damagedCharacters.length > 0 && { damagedCharacters }),
    ...(doc.defaultCharacter !== null && damagedCharacters.includes(doc.defaultCharacter) && { damagedDefault: doc.defaultCharacter }),
  };
}

/** `paths`: a packaged launch's (components.ts `compose`). */
export function loadConfig(path: string, platform: ShellPlatform = shellPlatform(), paths?: ConfigPaths): Config {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new ConfigError(i18n.t('appMain:config.notFound', { path }));
  }
  const dir = dirname(path);
  const config = parseConfig(text, { supportDir: dir, agentdStateDir: dir === DEFAULT_SUPPORT_DIR ? DEFAULT_AGENTD_STATE_DIR : join(dir, 'agentd'),
    catalog: (p) => readCatalog(p, platform), platform, paths });
  for (const warning of config.warnings) appendLog(config.supportDir, 'companion', `WARN config ${warning}`);
  return config;
}

/** Calls `changed` with why `load` throws after a change to the file at `path`, null once it no longer does, each time that
 *  differs from the last; `error`: the first. */
export function watchConfig(path: string, load: () => unknown, error: string | null, changed: (error: string | null) => void, interval = 1000): void {
  watchFile(path, { interval }, () => {
    let now: string | null = null;
    try {
      load();
    } catch (e) {
      now = errorText(e);
    }
    if (now !== error) changed(error = now);
  });
}

/** What stands in for a config.json that does not load: the defaults, no character and no program to start. */
export const unloadedConfig = (supportDir: string): Config =>
  parseConfig(JSON.stringify({ agentd_dir: '', python: '', agentd_port: 0 }), { supportDir, agentdStateDir: join(supportDir, 'agentd'),
    catalog: () => null, platform: shellPlatform() });
