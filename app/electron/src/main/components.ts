// The C11 files on disk: finding each component's payload and entrypoints, and the config.json fields a packaged launch writes.
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { i18n } from '../common/i18n.ts';
import {
  ComponentFailure, type ComponentPlatform, componentPlatform, dropUnmet, isVersion, type LockEntry, type Manifest, parseLock, parseManifest,
  type Reason,
} from '../common/components.ts';
import { type Config, ConfigError, type ShellPlatform } from '../common/config.ts';
import { isObject } from '../common/json.ts';

/** `source`: the app's own copy, or the one agentd installed in the component store. */
export interface Component {
  id: string; version: string; payload: string; entrypoints: Record<string, string>; requires: Record<string, string>; bytes: number;
  source: 'bundle' | 'store';
}

/** The ids whose store copy may stand in for the app's: the components whose paths go to agentd. */
export const STORE_IDS: readonly string[] = ['harness.pi', 'voice.gsv', 'voice.breeze'];

/** A store copy that was not used, and why. */
export interface StoreMiss { id: string; version: string; reason: Reason }

/** The real path, or null when it does not resolve. */
function real(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** `file` exists and, links resolved, stays under `root` (a real path). */
function inside(file: string, root: string): boolean {
  const path = real(file);
  return path !== null && path.startsWith(root + sep);
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * `bundle` (`Contents/Resources/components`) holds `<id>/` with `component.json` and `payload/`. `host` and `renderer`
 * have only `component.json`: their files sit in `Contents` (on Windows the portable directory) where `placed` says, and
 * their `payload` is `Contents`. Throws when the lock or `host` is unusable; any other component that
 * does not resolve, or requires one that does not, is left out of `components` and listed in `failures`.
 * `store.installed` (its `installed.json`) names a STORE_IDS copy at `<store.dir>/<id>/<version>/` that is used in place of the
 * bundled one when it resolves and the composition stays whole with it; else it is in `unused`.
 */
export function resolveComponents(lockPath: string, bundle: string, platform: ComponentPlatform,
  store?: { dir: string; installed: Record<string, string> }): { components: Component[]; failures: ComponentFailure[]; unused: StoreMiss[] } {
  const text = readText(lockPath);
  if (text === null) throw new ComponentFailure(null, 'lockInvalid');
  const lock = parseLock(text, platform);
  const contents = dirname(dirname(bundle));
  const load = (entry: LockEntry): { manifest: Manifest; component: Component } => {
    const fixed = entry.id === 'host' || entry.id === 'renderer';
    const dir = join(bundle, entry.id);
    const payload = fixed ? contents : join(dir, 'payload');
    const manifest = manifestAt(join(dir, 'component.json'), entry.id, platform);
    const fail = (reason: Reason) => new ComponentFailure(entry.id, reason, manifest.provides);
    if (!(fixed || (existsSync(payload) && statSync(payload).isDirectory()))) throw fail('componentMissing');
    if (manifest.id !== entry.id || manifest.version !== entry.version || manifest.sha256 !== entry.sha256
      || manifest.platform !== lock.platform) throw fail('manifestMismatch');
    const root = real(payload);
    if (root === null) throw fail('componentMissing');
    for (const target of Object.values(manifest.placed)) {
      if (!inside(join(contents, target), root)) throw fail('componentMissing');
    }
    const entrypoints: Record<string, string> = {};
    for (const [name, path] of Object.entries(manifest.entrypoints)) {
      let file = join(payload, path);
      if (fixed) {
        const place = Object.entries(manifest.placed).find(([source]) => path === source || path.startsWith(source + '/'));
        if (place === undefined) throw fail('entrypointMissing');
        file = join(contents, place[1] + path.slice(place[0].length));
      }
      if (!inside(file, root)) throw fail('entrypointMissing');
      entrypoints[name] = file;
    }
    return { manifest, component: { id: entry.id, version: entry.version, payload, entrypoints, requires: manifest.requires,
      bytes: manifest.bytes, source: 'bundle' } };
  };
  const loaded: { manifest: Manifest; component: Component }[] = [], failures: ComponentFailure[] = [];
  for (const entry of [lock.host, ...lock.components]) {
    try {
      loaded.push(load(entry));
    } catch (e) {
      if (!(e instanceof ComponentFailure) || entry.id === lock.host.id) throw e;
      failures.push(e);
    }
  }
  let chosen = loaded, before = failures, met = dropUnmet(lock, loaded.map((l) => l.manifest), failures);
  const unused: StoreMiss[] = [];
  for (const [id, version] of Object.entries(store?.installed ?? {})) {
    if (!STORE_IDS.includes(id)) continue;
    let copy: { manifest: Manifest; component: Component };
    try {
      copy = storeCopy(store!.dir, id, version, platform);
    } catch (e) {
      if (!(e instanceof ComponentFailure)) throw e;
      unused.push({ id, version, reason: e.reason });
      continue;
    }
    const trial = chosen.some((l) => l.manifest.id === id) ? chosen.map((l) => (l.manifest.id === id ? copy : l)) : [...chosen, copy];
    const trialBefore = before.filter((f) => f.component !== id);
    let next: ReturnType<typeof dropUnmet> | null;
    try {
      next = dropUnmet(lock, trial.map((l) => l.manifest), trialBefore);
    } catch (e) {
      if (!(e instanceof ComponentFailure)) throw e;
      next = null;
    }
    const kept = new Set(next?.kept.map((m) => m.id));
    // Taken only when it and everything the bundled copy kept still resolve.
    if (next === null || !kept.has(id) || met.kept.some((m) => !kept.has(m.id))) {
      unused.push({ id, version, reason: 'requirementUnmet' });
      continue;
    }
    chosen = trial;
    before = trialBefore;
    met = next;
  }
  const kept = new Set(met.kept.map((m) => m.id));
  return { components: chosen.filter((l) => kept.has(l.manifest.id)).map((l) => l.component), failures: met.failures, unused };
}

/** The store copy at `<store>/<id>/<version>/`: `component.json` and `payload/`. Throws ComponentFailure with the reason it does not hold. */
function storeCopy(store: string, id: string, version: string, platform: ComponentPlatform): { manifest: Manifest; component: Component } {
  if (!isVersion(version)) throw new ComponentFailure(id, 'componentMissing');
  const dir = join(store, id, version), payload = join(dir, 'payload');
  const text = readText(join(dir, 'component.json'));
  if (text === null) throw new ComponentFailure(id, 'componentMissing');
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new ComponentFailure(id, 'manifestInvalid');
  }
  if (isObject(doc) && (doc.id !== id || doc.version !== version || doc.platform !== platform)) throw new ComponentFailure(id, 'manifestMismatch');
  const manifest = parseManifest(text, platform);
  if (manifest === null) throw new ComponentFailure(id, 'manifestInvalid');
  const root = real(payload);
  if (root === null || !statSync(root).isDirectory()) throw new ComponentFailure(id, 'componentMissing', manifest.provides);
  const entrypoints: Record<string, string> = {};
  for (const [name, path] of Object.entries(manifest.entrypoints)) {
    const file = join(payload, path);
    if (!inside(file, root)) throw new ComponentFailure(id, 'entrypointMissing', manifest.provides);
    entrypoints[name] = file;
  }
  return { manifest, component: { id, version, payload, entrypoints, requires: manifest.requires, bytes: manifest.bytes, source: 'store' } };
}

/** `<store>/installed.json` as id → version; empty when there is none, null when it does not parse. */
function readInstalled(store: string): Record<string, string> | null {
  const text = readText(join(store, 'installed.json'));
  if (text === null) return {};
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(doc)) return null;
  return Object.fromEntries(Object.entries(doc).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

function manifestAt(path: string, id: string, platform: ComponentPlatform): Manifest {
  const data = readText(path);
  if (data === null) throw new ComponentFailure(id, 'componentMissing');
  const manifest = parseManifest(data, platform);
  if (manifest === null) throw new ComponentFailure(id, 'manifestInvalid');
  if (manifest.id !== id) throw new ComponentFailure(id, 'manifestMismatch');
  return manifest;
}

/** What the lock resolved to; a path is null when its component is in `missing`. */
export interface Composition {
  agentd: string | null; python: string | null; renderer: string | null; webUI: string | null; launcher: string | null;
  /** `harness.pi` → its payload directory. */
  harnessSites: Record<string, string>;
  /** `voice.gsv`'s gsv.cpp server and text sidecar script; null without that optional component. */
  gsvServer: string | null; gsvSidecar: string | null;
  /** `voice.breeze`'s breeze-server; null without that optional component. */
  breezeServer: string | null;
  /** Components other than host that did not resolve → why. */
  missing: Record<string, Reason>;
  /** The payloads of the `characters.` components, in lock order: what the seed library is composed of. */
  characters: string[];
  /** The host manifest's `requires`. */
  hostRequires: Record<string, string>;
  /** Every component that resolved, in lock order (a store copy not in the lock last): what `components.list` answers. */
  inUse: ComponentInUse[];
}

export interface ComponentInUse { id: string; version: string; bytes: number; source: 'bundle' | 'store' }

/**
 * A packaged launch's components, with the store copies `store` (common/config.ts componentStoreDir) holds; `log` gets one
 * line for each store copy not used. Throws ConfigError when the lock or the host is unusable; nothing starts then.
 */
export function prepareComponents(options: { resources: string; platform: ShellPlatform; store?: string; log?: (line: string) => void }): Composition {
  const { resources, store, log = () => {} } = options, platform = componentPlatform(options.platform);
  let installed = store === undefined ? null : readInstalled(store);
  if (store !== undefined && installed === null) {
    log(`component store ${store}: installed.json unreadable`);
    installed = {};
  }
  let resolved: { components: Component[]; failures: ComponentFailure[]; unused: StoreMiss[] };
  try {
    resolved = resolveComponents(join(resources, 'composition.lock.json'), join(resources, 'components'), platform,
      store === undefined ? undefined : { dir: store, installed: installed! });
  } catch (e) {
    if (!(e instanceof ComponentFailure)) throw e;
    throw new ConfigError(i18n.t('appMain:components.unusable', { component: e.component ?? 'composition.lock.json', reason: e.reason }));
  }
  for (const miss of resolved.unused) log(`component ${miss.id} ${miss.version} in ${store} not used: ${miss.reason}`);
  const missing: Record<string, Reason> = {};
  for (const f of resolved.failures) if (f.component !== null) missing[f.component] = f.reason;
  const url = (id: string, pick: (c: Component) => string | undefined): string | null => {
    if (Object.hasOwn(missing, id)) return null;
    const component = resolved.components.find((c) => c.id === id);
    if (component === undefined) {
      missing[id] = 'componentMissing';
      return null;
    }
    const value = pick(component);
    if (value === undefined) {
      missing[id] = 'entrypointMissing';
      return null;
    }
    return value;
  };
  const agentd = url('agentd', (c) => (existsSync(join(c.payload, 'agentd')) ? join(c.payload, 'agentd') : undefined));
  const launcher = url('agentd', (c) => c.entrypoints.launcher), python = url('runtime.python', (c) => c.entrypoints.python);
  const renderer = url('renderer', (c) => c.entrypoints.executable), webUI = url('web-ui', (c) => c.payload);
  // Optional: a lock without voice.gsv leaves it out of `missing`.
  const voiced = Object.hasOwn(missing, 'voice.gsv') || resolved.components.some((c) => c.id === 'voice.gsv');
  const gsvServer = voiced ? url('voice.gsv', (c) => c.entrypoints.server) : null;
  const gsvSidecar = voiced ? url('voice.gsv', (c) => c.entrypoints.sidecar) : null;
  // Optional too: a lock without voice.breeze leaves it out of `missing`.
  const breezed = Object.hasOwn(missing, 'voice.breeze') || resolved.components.some((c) => c.id === 'voice.breeze');
  const breezeServer = breezed ? url('voice.breeze', (c) => c.entrypoints.server) : null;
  return {
    agentd: Object.hasOwn(missing, 'agentd') ? null : agentd, python, renderer, webUI, launcher,
    // agentd exits 2 on any other --harness-site ID (C9).
    harnessSites: Object.fromEntries(resolved.components.filter((c) => c.id === 'harness.pi').map((c) => [c.id, c.payload])),
    gsvServer: Object.hasOwn(missing, 'voice.gsv') ? null : gsvServer, gsvSidecar, breezeServer,
    missing, characters: resolved.components.filter((c) => c.id.startsWith('characters.')).map((c) => c.payload),
    // The host always resolves: prepare throws otherwise.
    hostRequires: resolved.components.find((c) => c.id === 'host')!.requires,
    inUse: resolved.components.map((c) => ({ id: c.id, version: c.version, bytes: c.bytes, source: c.source })),
  };
}

/** `config` with the composition's paths for agentd, as setComposition writes them: what a restart launches with. */
export function composedConfig(config: Config, composition: Composition): Config {
  const voiced = composition.gsvServer !== null && composition.gsvSidecar !== null;
  return { ...config, harnessSites: composition.harnessSites, gsvServer: voiced ? composition.gsvServer! : '',
    gsvSidecarScript: voiced ? composition.gsvSidecar! : '', breezeServer: composition.breezeServer ?? '', missingComponents: composition.missing };
}

/** Sets the composition's paths and `missing_components` on a config.json object, keeping its other keys. */
export function setComposition(c: Record<string, unknown>, composition: Composition): void {
  // A missing component's paths are empty: `missing_components` keeps its child from starting.
  c.avatar_executable = composition.renderer ?? '';
  c.agentd_dir = composition.agentd ?? '';
  c.python = composition.python ?? '';
  c.agentd_launcher = composition.launcher ?? '';
  c.harness_sites = composition.harnessSites;
  if (composition.gsvServer !== null && composition.gsvSidecar !== null) {
    c.gsv_server = composition.gsvServer;
    c.gsv_sidecar_script = composition.gsvSidecar;
  } else {
    delete c.gsv_server;
    delete c.gsv_sidecar_script;
  }
  if (composition.breezeServer !== null) c.breeze_server = composition.breezeServer;
  else delete c.breeze_server;
  if (Object.keys(composition.missing).length > 0) c.missing_components = composition.missing;
  else delete c.missing_components;
}
