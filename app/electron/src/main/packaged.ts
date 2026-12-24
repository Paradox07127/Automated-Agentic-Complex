// A launch from the app bundle: the app's `Resources/distribution.json`, its parts (components.ts `compose`), config.json in the support dir and
// the empty character library a first launch gets. An app without distribution.json (Electron from the repo) prepares nothing.
import { spawn } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { i18n } from '../common/i18n.ts';
import { componentStoreDir, ConfigError, IDS } from '../common/config.ts';
import { readCatalogDocument } from './catalog.ts';
import { ASK } from '../common/settings.ts';
import { compose, type Composition } from './components.ts';
import { writeAtomic } from './files.ts';
import { appendLog } from './log.ts';
import { configStore, configText } from './config-store.ts';
import { pythonFlags } from './platform/index.ts';
import { asObject, errorText } from '../../../../protocol/ui-bridge/values.mts';
import type { ShellPlatform } from '../../../../protocol/ui-bridge/shell.mts';

interface Distribution { id: string; port: number; buildVersion: string }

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
  const { id, layout, port, buildVersion } = o;
  if (layout !== 'portable'
    || typeof id !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,79}$/.test(id)
    || typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535
    || typeof buildVersion !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z.-]{0,63}$/.test(buildVersion)) {
    throw new ConfigError(i18n.t('appMain:packaged.invalidDistribution'));
  }
  return { id, port, buildVersion };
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
  /** Runs `file` to its exit, stdin closed: stdout dropped and stderr returned. Past `limitMs` it is killed (status null). */
  run(file: string, args: string[], limitMs?: number): Promise<{ status: number | null; stderr: string }>;
}

export const nodePorts: PackagedPorts = {
  run(file, args, limitMs) {
    return new Promise((resolve, reject) => {
      const child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], timeout: limitMs });
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stderr }));
    });
  },
};

/** The window a launch shows while it prepares (index.ts); `close` does nothing when it was not opened. */
export interface PreparingView {
  open(): void;
  close(): void;
}

/** How long the launch waits for the library prune. */
const PRUNE_LIMIT_MS = 30_000;

/** How long a launch prepares before its PreparingView opens. */
const PREPARING_DELAY_MS = 400;

export interface PackagedLaunch {
  /** `<supportBase>/<id>/config.json`. */
  configPath: string;
  composition: Composition;
  /** The web-ui payload's `ui/` (its `art/` inside). */
  webRoot: string;
  /** `config.json.unreadable` when this launch found config.json no JSON object and copied it there; else null. */
  configSetAside: string | null;
}

/** config.json's mark after a launch replaced a missing or unreadable file: its switches are defaults, none the user's, until
 *  her first save of a sharing switch drops it. */
export const DEFAULTS_MARK = 'settings_defaulted';

/** What earlier versions wrote of the app's own parts. */
const EARLIER_PATHS = ['avatar_app', 'avatar_executable', 'agentd_dir', 'python', 'agentd_launcher', 'harness_sites', 'gsv_server', 'gsv_sidecar_script',
  'breeze_server', 'missing_components'];

/** Whether config.json at `path` carries DEFAULTS_MARK; false when it does not read. */
export function settingsDefaulted(path: string): boolean {
  return configStore.read(path)?.[DEFAULTS_MARK] === true;
}

/**
 * The pages' directory. A packaged launch's web root; otherwise (a `--config` launch,
 * the repo) the app's bundled web-ui `ui/` when it has one, else null, for the caller's own default.
 */
export function webRoot(resources: string, launch: PackagedLaunch | null): string | null {
  if (launch !== null) return launch.webRoot;
  return existsSync(join(resources, 'components/web-ui/payload')) ? join(resources, 'components/web-ui/payload/ui') : null;
}

/** Whether a character's folder in the library's `user` still holds an import's temporary folder. */
const importStopped = (user: string): boolean => existsSync(user) && readdirSync(user, { withFileTypes: true })
  .some((role) => role.isDirectory() && readdirSync(join(user, role.name)).some((name) => /^\.import-.*\.tmp$/.test(name)));

const rowsOutdated = (catalog: string): boolean => {
  try {
    return readCatalogDocument(catalog).entries.some((e) => e.render === undefined);
  } catch {
    return false;
  }
};

type PackagedOptions = { resources: string; supportBase: string; agentdStateDir: string; platform: ShellPlatform };

/**
 * After the instance lock: finds the app's parts, writes an empty character library on the first launch,
 * and writes config.json: user settings and a user's catalog kept, an unreadable
 * file copied aside first. Throws ConfigError when the pages are unusable or that copy fails; config.json is
 * unchanged then. Whether its values hold is loadConfig's to say. Null without distribution.json.
 * `agentdStateDir` is the app's own id's; another id's is `agentd-<id>` beside it.
 * `view` opens once PREPARING_DELAY_MS has passed, and is closed before this settles.
 */
export async function preparePackaged(options: PackagedOptions, ports: PackagedPorts = nodePorts, view: PreparingView | null = null): Promise<PackagedLaunch | null> {
  const timer = setTimeout(() => view?.open(), PREPARING_DELAY_MS);
  try {
    return await prepare(options, ports);
  } finally {
    clearTimeout(timer);
    view?.close();
  }
}

async function prepare(options: PackagedOptions, ports: PackagedPorts): Promise<PackagedLaunch | null> {
  const { resources, platform } = options;
  const manifest = distribution(resources);
  if (manifest === null) return null;
  const support = join(options.supportBase, manifest.id);
  // agentd's tools default to the app's own id's state dir.
  const agentdStateDir = manifest.id === IDS.appId ? options.agentdStateDir : join(dirname(options.agentdStateDir), `agentd-${manifest.id}`);
  mkdirSync(support, { recursive: true, mode: 0o700 });
  chmodSync(support, 0o700);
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
    if (original !== null) configSetAside = join(support, 'config.json.unreadable');
    config = { agentd_port: manifest.port, characters: [], [DEFAULTS_MARK]: true };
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
  const composition = compose({ resources, platform, store, log: (line) => appendLog(logDir(), 'companion', line) });
  const webRoot = join(resources, 'components/web-ui/payload/ui');
  if (!existsSync(join(webRoot, 'main.html'))) throw new ConfigError(i18n.t('appMain:packaged.webUiUnusable'));
  if (typeof config.character_catalog === 'string' && !existsSync(config.character_catalog)) {
    appendLog(logDir(), 'companion', `ERROR config character_catalog missing: ${config.character_catalog}`);
    delete config.character_catalog;
  }
  if (!Object.hasOwn(config, 'character_catalog')) {
    const library = join(support, 'character-libraries', `seed-${manifest.buildVersion}`, 'current.json');
    // agentd deletes what the catalog does not name, so a library that lost its catalog gets no empty one.
    if (!existsSync(library) && !existsSync(join(dirname(library), 'packages'))) {
      mkdirSync(dirname(library), { recursive: true });
      writeAtomic(library, JSON.stringify({ schema: 'endfield-character-library/v2', revision: 1, characters: [] }));
    }
    config.character_catalog = library;
  }
  for (const key of EARLIER_PATHS) delete config[key];
  // An earlier version's pace named quiet: she spoke only when asked.
  if (config.interaction_preset === 'quiet') Object.assign(config, { interaction_preset: 'balanced', proactive_speech: false });
  // An earlier version's close-up followed the chat page.
  if (config.render_camera_auto_closeup === 'session') config.render_camera_auto_closeup = 'events';
  // An earlier version kept the rub on her head apart; its page showed both as one switch, on while either was.
  if (Object.hasOwn(config, 'head_pat')) {
    config.touch_regions = config.touch_regions !== false || config.head_pat === true;
    delete config.head_pat;
  }
  // An earlier version had a switch each for window text, web pages and actions, and a level for the first. The one switch in their place
  // reads all that at the widest level, so only who had all of it on has agreed to it. Background screenshots took only a window whose
  // text was read and too short; without the text they take every window, which nobody has agreed to either.
  const level = config.screen_context_level ?? 'focused';
  const texts = [config.share_window_text === true && level !== 'status', config.share_page_text === true, config.share_actions === true];
  if (config.share_screen_text === undefined) {
    const all = level === 'window' && !texts.includes(false), shots = config.share_background_screenshots === true;
    config.share_screen_text = all || (texts.includes(true) || shots ? ASK : false);
    if (!all && shots) config.share_background_screenshots = ASK;
  }
  for (const key of ['share_window_text', 'share_page_text', 'share_actions', 'screen_context_level']) delete config[key];
  if (!Object.hasOwn(config, 'support_dir')) config.support_dir = support;
  if (!Object.hasOwn(config, 'agentd_state_dir')) config.agentd_state_dir = agentdStateDir;
  // An earlier version kept these choices in agentd's own files.
  const kept = (file: string) => configStore.read(join(String(config.agentd_state_dir), file)) ?? {};
  const runtime = kept('character-runtime.json'), motion = kept('motion-settings.json'), sent = asObject(motion.parameters) ?? {};
  for (const [key, value] of Object.entries({
    reply_language: runtime.reply_language, web_access: runtime.web_access, history_retention: runtime.history_retention,
    motion_realtime: motion.backend === undefined ? undefined : motion.backend !== 'game',
    motion_steps: sent.steps, motion_text_weight: sent.text_weight, motion_path_weight: sent.path_weight,
  })) if (value !== undefined && !Object.hasOwn(config, key)) config[key] = value;
  // The set-aside config may have kept her off the web.
  if (configSetAside !== null) config.web_access ??= 'off';
  const text = configText(config);
  if (original !== text) {
    if (configSetAside !== null) {
      try {
        copyFileSync(configPath, configSetAside);
      } catch {
        throw new ConfigError(i18n.t('appMain:packaged.configNotJson', { path: configPath }));
      }
      appendLog(support, 'companion', `ERROR config.json is no JSON object: copied to ${basename(configSetAside)}, the defaults take its place`);
    }
    writeAtomic(configPath, text, 0o600);
  }
  const catalog = config.character_catalog;
  // agentd prunes the library once it runs; only a stopped import's overlay has to be back in place before anything reads it,
  // and the rows an earlier release wrote have to say whom the renderer can draw.
  if (typeof catalog === 'string' && catalog === join(support, 'character-libraries', basename(dirname(catalog)), 'current.json')
    && (importStopped(join(dirname(catalog), 'user')) || rowsOutdated(catalog))) {
    try {
      const result = await ports.run(composition.paths.python,
        [...pythonFlags(true, platform), join(composition.paths.agentdDir, 'character_tool.py'), 'prune', '--catalog', catalog], PRUNE_LIMIT_MS);
      const notice = result.stderr.trim();
      if (notice !== '' || result.status !== 0) {
        appendLog(logDir(), 'companion', notice || `library prune deferred: character tool exit ${result.status}`);
      }
    } catch (error) {
      appendLog(logDir(), 'companion', `library prune deferred: ${errorText(error)}`);
    }
  }
  return { configPath, composition, webRoot, configSetAside };
}
