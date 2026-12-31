// Finds and reads config.json and the character library it names; the decoding is src/common/config.ts.
import { existsSync, readFileSync, watchFile } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { i18n } from '../common/i18n.ts';
import { type Catalog, type CatalogEntry, type Config, ConfigError, type ConfigPaths, parseConfig } from '../common/config.ts';
import { configStore } from './config-store.ts';
import { readCatalogDocument } from './catalog.ts';
import { appendLog } from './log.ts';
import { defaultDirs, shellPlatform, traits } from './platform/index.ts';
import { errorText } from '../../../../protocol/ui-bridge/values.mts';
import type { ShellPlatform } from '../../../../protocol/ui-bridge/shell.mts';

export const DEFAULT_SUPPORT_DIR = defaultDirs().supportDir;
export const DEFAULT_AGENTD_STATE_DIR = defaultDirs().agentdStateDir;
export const DEFAULT_WEB_LOGS_DIR = defaultDirs().webLogsDir;

/** The value after `--config`, else the installed app's `<support dir>/config.json`. */
export function configPathFromArgs(argv: readonly string[]): string {
  const i = argv.indexOf('--config');
  return i >= 0 && i + 1 < argv.length ? resolve(argv[i + 1]!) : join(DEFAULT_SUPPORT_DIR, 'config.json');
}

/** The whole number after `flag`, NaN without one. */
function numberFromArgs(argv: readonly string[], flag: string): number {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length && /^\d+$/.test(argv[i + 1]!) ? Number(argv[i + 1]) : NaN;
}

/** The seconds after `--quit-after` (1–600) for a test run that quits by itself, else null. */
export function quitAfterFromArgs(argv: readonly string[]): number | null {
  const seconds = numberFromArgs(argv, '--quit-after');
  return seconds >= 1 && seconds <= 600 ? seconds : null;
}

/** The process after `--windows-of`, for a test run with `--no-attention` that opens a window of its own for her, else null. */
export function windowsOfFromArgs(argv: readonly string[]): number | null {
  return numberFromArgs(argv, '--windows-of') || null;
}

/**
 * The support dir the config.json at `configPath` runs with, for the instance lock and the runtime config alike: its
 * `support_dir`, also when it does not load; without one, its own folder.
 */
export function supportDirOf(configPath: string): string {
  const value = configStore.read(configPath)?.support_dir;
  return typeof value === 'string' ? value : dirname(configPath);
}

/** Whether the renderer has anything to show of a character, which on Windows also needs the `vulkan_frame` efw reads; undefined
 *  for a catalog row that does not say. */
export const drawn = ({ render, vulkan_frame }: Pick<CatalogEntry, 'render' | 'vulkan_frame'>, platform: ShellPlatform): boolean | undefined =>
  render && traits(platform).rendererNeedsVulkanFrame ? vulkan_frame : render;

/** A library's characters by its catalog alone: a package that does not load is found out by the renderer and agentd. */
function readCatalog(path: string, platform: ShellPlatform): Catalog | null {
  if (!existsSync(path)) return null;
  const { entries, defaultCharacter } = readCatalogDocument(path);
  return { characters: entries.filter((e) => e.worn_by === undefined).map((e) => ({ id: e.id, name: e.name, gender: e.gender, renderEnabled: drawn(e, platform) })),
    worn: entries.flatMap(({ id, name, worn_by: by }) => (by === undefined ? [] : [{ id, name, by }])), defaultCharacterID: defaultCharacter };
}

const agentdStateDirIn = (supportDir: string) => supportDir === DEFAULT_SUPPORT_DIR ? DEFAULT_AGENTD_STATE_DIR : join(supportDir, 'agentd');

/** `paths`: a packaged launch's (components.ts `compose`). */
export function loadConfig(path: string, platform: ShellPlatform = shellPlatform(), paths?: ConfigPaths): Config {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new ConfigError(i18n.t('appMain:config.notFound', { path }));
  }
  const dir = dirname(path);
  const config = parseConfig(text, { supportDir: dir, agentdStateDir: agentdStateDirIn(dir),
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
  parseConfig(JSON.stringify({ agentd_dir: '', python: '', agentd_port: 0 }), { supportDir, agentdStateDir: agentdStateDirIn(supportDir),
    catalog: () => null, platform: shellPlatform() });
