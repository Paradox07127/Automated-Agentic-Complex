// A launch from the app bundle: the app's `Resources/distribution.json`, its components (components.ts `prepareComponents`), config.json in the support dir and
// the seed character library. An app without distribution.json (Electron from the repo) prepares nothing.
import { spawn } from 'node:child_process';
import {
  chmodSync, closeSync, constants, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { i18n } from '../common/i18n.ts';
import { componentStoreDir, ConfigError, IDS, parseConfig, type ShellPlatform } from '../common/config.ts';
import { asObject } from '../common/json.ts';
import { current } from '../common/settings.ts';
import { type Composition, prepareComponents, setComposition } from './components.ts';
import { readCatalog } from './config.ts';
import { writeAtomic } from './files.ts';
import { appendLog } from './log.ts';
import { configText } from './ops/settings.ts';
import { packagedAppDir, pythonFlags } from './platform/index.ts';

interface Distribution { id: string; port: number; buildVersion: string; defaultCharacter: string | null }

/** `Resources/distribution.json`; null without one. Throws for one that does not decode or pass the checks. */
function distribution(resources: string): Distribution | null {
  const path = join(resources, 'distribution.json');
  if (!existsSync(path)) return null;
  let m: unknown;
  try {
    m = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new ConfigError(i18n.t('appMain:packaged.invalidDistribution'));
  }
  const o = asObject(m) ?? {};
  const { id, layout, port, buildVersion } = o, defaultCharacter = o.defaultCharacter ?? null;
  if (o.schema !== 'endfield-distribution/v3' || layout !== 'portable'
    || typeof id !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,79}$/.test(id)
    || typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535
    || typeof buildVersion !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z.-]{0,63}$/.test(buildVersion)
    || (defaultCharacter !== null && typeof defaultCharacter !== 'string')) {
    throw new ConfigError(i18n.t('appMain:packaged.invalidDistribution'));
  }
  return { id, port, buildVersion, defaultCharacter };
}

/** A packaged app's (it has `Resources/distribution.json`) `Contents`, on Windows its portable directory; else null. */
export function packagedContents(resources: string): string | null {
  return existsSync(join(resources, 'distribution.json')) ? dirname(resources) : null;
}

/**
 * The packaged app's `<supportBase>/<id>/config.json`, read only, so the instance lock can be
 * taken before `preparePackaged` writes anything; null without distribution.json.
 */
export function packagedConfigPath(resources: string, supportBase: string): string | null {
  const manifest = distribution(resources);
  return manifest === null ? null : join(supportBase, manifest.id, 'config.json');
}

export interface PackagedPorts {
  /** Runs `file` to its exit, stdin closed: stdout and stderr appended to `log` when given, else stdout dropped and stderr returned. */
  run(file: string, args: string[], log?: string): Promise<{ status: number | null; stderr: string }>;
}

export const nodePorts: PackagedPorts = {
  run(file, args, log) {
    return new Promise((resolve, reject) => {
      const fd = log === undefined ? null : openSync(log, 'a');
      let settled = false;
      const settle = (done: () => void) => {
        if (settled) return;
        settled = true;
        if (fd !== null) closeSync(fd);
        done();
      };
      let child;
      try {
        child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', fd ?? 'pipe'] });
      } catch (e) {
        settle(() => reject(e));
        return;
      }
      let stderr = '';
      child.stdout!.on('data', (chunk: Buffer) => {
        if (fd !== null) writeSync(fd, chunk);
      });
      child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
      child.on('error', (e) => settle(() => reject(e)));
      child.on('close', (status) => settle(() => resolve({ status, stderr })));
    });
  },
};

/** The window a launch shows while it prepares (index.ts). */
export interface PreparingView {
  open(): void;
  close(): void;
}

/** How long a launch prepares before its PreparingView opens. */
export const PREPARING_DELAY_MS = 400;

export interface PackagedLaunch {
  /** `<supportBase>/<id>/config.json`, written with the composition's paths. */
  configPath: string;
  /** Launcher (`launcher`), renderer executable (`renderer`) and the missing components (`missing`) among the rest. */
  composition: Composition;
  /** The web-ui payload's `ui/` (its `art/` inside). */
  webRoot: string;
  /** `config.json.unreadable` (`-2`, `-3` … beside earlier ones) when this launch found config.json no JSON object and copied it there; else null. */
  configSetAside: string | null;
}

/**
 * The pages' directory. A packaged launch's web root; otherwise (a `--config` launch,
 * the repo) the app's bundled web-ui `ui/` when it has one, else null, for the caller's own default.
 */
export function webRoot(resources: string, launch: PackagedLaunch | null): string | null {
  if (launch !== null) return launch.webRoot;
  return existsSync(join(resources, 'components/web-ui/payload')) ? join(resources, 'components/web-ui/payload/ui') : null;
}

/** `<dir>/<name>`, else `<name>-2`, `-3` … : the first that does not exist. */
function freePath(dir: string, name: string): string {
  let path = join(dir, name);
  for (let n = 2; existsSync(path); n += 1) path = join(dir, `${name}-${n}`);
  return path;
}

/** The package file a `characters.` payload holds at its root, its only `.acchar`. */
function payloadPackage(payload: string): string {
  const found = readdirSync(payload).filter((name) => name.endsWith('.acchar'));
  if (found.length !== 1) throw new ConfigError(i18n.t('appMain:packaged.composeFailed', { error: `${payload}: ${found.length} package files` }));
  return join(payload, found[0]!);
}

type PackagedOptions = { resources: string; supportBase: string; agentdStateDir: string; platform: ShellPlatform };

/**
 * After the instance lock: resolves the components, seeds the character library on the first launch,
 * and writes config.json: managed paths recomputed on every launch, user settings and a user's catalog kept, the old file
 * backed up first. Throws ConfigError when the components, the seed or the prospective config are unusable; config.json is
 * unchanged then. Null without distribution.json. `agentdStateDir` is the app's own id's; another id's is `agentd-<id>` beside it.
 * `view` opens once `delayMs` has passed, and is closed before this settles.
 */
export async function preparePackaged(options: PackagedOptions, ports: PackagedPorts = nodePorts, view: PreparingView | null = null,
  delayMs = PREPARING_DELAY_MS): Promise<PackagedLaunch | null> {
  let shown = false;
  const show = () => {
    if (shown || view === null) return;
    shown = true;
    view.open();
  };
  const timer = setTimeout(show, delayMs);
  try {
    return await prepare(options, ports);
  } finally {
    clearTimeout(timer);
    if (shown) view!.close();
  }
}

async function prepare(options: PackagedOptions, ports: PackagedPorts): Promise<PackagedLaunch | null> {
  const { resources, platform } = options;
  const manifest = distribution(resources);
  if (manifest === null) return null;
  const build = manifest.buildVersion;
  const support = join(options.supportBase, manifest.id);
  // agentd's tools default to the app's own id's state dir.
  const agentdStateDir = manifest.id === IDS.appId ? options.agentdStateDir : join(dirname(options.agentdStateDir), `agentd-${manifest.id}`);
  mkdirSync(support, { recursive: true, mode: 0o700 });
  chmodSync(support, 0o700);
  const avatar = packagedAppDir(resources, platform);
  const configPath = join(support, 'config.json');
  const original = existsSync(configPath) ? readFileSync(configPath, 'utf8') : null;
  let existing: Record<string, unknown> | null = null;
  if (original !== null) {
    try {
      existing = asObject(JSON.parse(original));
    } catch { /* set aside below */ }
  }
  let configSetAside: string | null = null;
  let config: Record<string, unknown>;
  if (existing !== null) {
    config = existing;
  } else {
    // Copied aside just before the new config replaces it, so a launch that fails leaves it in place.
    if (original !== null) configSetAside = freePath(support, 'config.json.unreadable');
    config = {
      agentd_port: manifest.port, characters: [],
      // Not control+space: macOS switches the input source on it.
      voice_hotkey: current({}, null, platform).values.voice_hotkey, hotkey_quick_input: 'control+option+space', hotkey_look: 'control+option+l',
      hotkey_toggle_avatar: 'control+option+h', hotkey_click_through: 'control+option+p', hotkey_radial_menu: 'control+option+r',
      hotkey_selection: 'control+option+s',
      sense_input_counts: true,
      share_page_text: false, share_window_text: false, share_typed_text: false, share_actions: false, share_agent_sessions: false,
      share_screenshots: false,
      proactive_speech: true, mute: false,
      system_notifications: true, hide_on_screen_capture: true,
    };
    // The set-aside config named the library the user's characters were imported into, which may be an earlier build's.
    const libraries = join(support, 'character-libraries');
    const kept = configSetAside === null || !existsSync(libraries) ? [] : readdirSync(libraries)
      .map((name) => join(libraries, name, 'current.json')).filter((path) => existsSync(path))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    if (kept.length > 0) config.character_catalog = kept[0];
  }
  const logDir = () => (typeof config.support_dir === 'string' ? config.support_dir : support);
  // The store agentd installs into for the state dir it runs with.
  const store = componentStoreDir(typeof config.agentd_state_dir === 'string' ? config.agentd_state_dir : agentdStateDir, platform);
  const resolved = prepareComponents({ resources, platform, store, log: (line) => appendLog(logDir(), 'companion', line) });
  const webUI = resolved.webUI;
  if (webUI === null) {
    throw new ConfigError(i18n.t('appMain:packaged.webUiUnusable', { reason: resolved.missing['web-ui'] }));
  }
  const flags = pythonFlags(true, platform);
  // The components a seed library needs but lacks.
  const seedLacking = Object.keys(resolved.missing)
    .filter((id) => id.startsWith('characters.') || id === 'agentd' || id === 'runtime.python').sort();
  const seedTools = (): { agentd: string; python: string } => {
    if (seedLacking.length > 0 || resolved.agentd === null || resolved.python === null) {
      throw new ConfigError(i18n.t('appMain:packaged.seedMissing', { ids: seedLacking.join(' ') }));
    }
    return { agentd: resolved.agentd, python: resolved.python };
  };
  /** Why the library at `path` cannot be read; null when it can. */
  const catalogProblem = (path: string): string | null => {
    try {
      return readCatalog(path, platform) === null ? i18n.t('appMain:packaged.catalogMissing', { path }) : null;
    } catch (e) {
      return i18n.t('appMain:packaged.catalogInvalid', { error: e instanceof Error ? e.message : String(e) });
    }
  };
  // Composes the `characters.` payloads into a new library at `output`; returns its `current.json`.
  const compose = async (output: string): Promise<string> => {
    const { agentd, python } = seedTools();
    const r = await ports.run(python, [...flags, join(agentd, 'character_tool.py'), 'compose', ...resolved.characters.flatMap((p) => ['--package', payloadPackage(p)]),
      ...(manifest.defaultCharacter === null ? [] : ['--default', manifest.defaultCharacter]), '--output', output]);
    if (r.status !== 0) throw new ConfigError(i18n.t('appMain:packaged.composeFailed', { error: r.stderr }));
    return join(output, 'current.json');
  };
  if (typeof config.character_catalog === 'string' && !existsSync(config.character_catalog)) {
    appendLog(logDir(), 'companion', `ERROR config character_catalog missing: ${config.character_catalog}`);
    delete config.character_catalog;
  }
  // A library of the old package format cannot be read or migrated: the app's own is deleted and a new one seeded below.
  if (typeof config.character_catalog === 'string') {
    let schema: unknown;
    try {
      schema = JSON.parse(readFileSync(config.character_catalog, 'utf8')).schema;
    } catch {
      schema = undefined;
    }
    if (schema === 'endfield-character-library/v1') {
      const old = dirname(config.character_catalog);
      appendLog(logDir(), 'companion', `old-format character library dropped: ${old}`);
      if (dirname(old) === join(support, 'character-libraries')) rmSync(old, { recursive: true, force: true });
      delete config.character_catalog;
    }
  }
  const library = join(support, 'character-libraries', `seed-${build}`);
  // Every path but the first launch without a seed library drops it.
  delete config.character_library_missing;
  if (!Object.hasOwn(config, 'character_catalog') && !existsSync(library) && seedLacking.length > 0) {
    // A later launch with every seed component builds it; until then the config needs one character.
    appendLog(logDir(), 'companion', `seed library not built: ${seedLacking.join(' ')}`);
    config.character_library_missing = seedLacking;
    if ((Array.isArray(config.characters) ? config.characters : []).length === 0 && manifest.defaultCharacter !== null) {
      config.characters = [{ id: manifest.defaultCharacter, name: manifest.defaultCharacter, avatar_app: avatar, avatar_args: [] }];
    }
  } else if (!Object.hasOwn(config, 'character_catalog')) {
    if (!existsSync(library)) {
      const stage = freePath(support, `.characters-${build}`);
      try {
        const problem = catalogProblem(await compose(stage));
        if (problem !== null) throw new ConfigError(problem);
        mkdirSync(dirname(library), { recursive: true });
        try {
          renameSync(stage, library);
        } catch (e) {
          if (!existsSync(library)) throw e;
        }
      } finally {
        rmSync(stage, { recursive: true, force: true });
      }
    }
    config.character_catalog = join(library, 'current.json');
  }
  // Recompute managed paths on every launch so moving the app is safe.
  config.avatar_app = avatar;
  setComposition(config, resolved);
  if (!Object.hasOwn(config, 'support_dir')) config.support_dir = support;
  if (!Object.hasOwn(config, 'agentd_state_dir')) config.agentd_state_dir = agentdStateDir;
  const text = configText(config);
  // Validate the complete prospective config before changing the old one.
  parseConfig(text, { supportDir: support, agentdStateDir, catalog: (path) => readCatalog(path, platform), platform });
  if (original !== text) {
    if (configSetAside !== null) {
      try {
        copyFileSync(configPath, configSetAside, constants.COPYFILE_EXCL);
      } catch {
        throw new ConfigError(i18n.t('appMain:packaged.configNotJson', { path: configPath }));
      }
      appendLog(support, 'companion', `ERROR config.json is no JSON object: copied to ${basename(configSetAside)}, the defaults take its place`);
    }
    writeAtomic(configPath, text, 0o600);
  }
  const catalog = config.character_catalog;
  if (typeof catalog === 'string' && basename(catalog) === 'current.json'
    && dirname(dirname(catalog)) === join(support, 'character-libraries')
    && resolved.python !== null && resolved.agentd !== null) {
    const tool = join(resolved.agentd, 'character_tool.py');
    if (existsSync(tool)) {
      try {
        const result = await ports.run(resolved.python, [...flags, tool, 'prune', '--catalog', catalog]);
        const notice = result.stderr.trim();
        if (notice !== '' || result.status !== 0) {
          appendLog(logDir(), 'companion', notice || `library prune deferred: character tool exit ${result.status}`);
        }
      } catch (error) {
        appendLog(logDir(), 'companion', `library prune deferred: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return { configPath, composition: resolved, webRoot: join(webUI, 'ui'), configSetAside };
}
