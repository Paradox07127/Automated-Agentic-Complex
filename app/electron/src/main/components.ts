// The C11 files on disk: finding each component's payload and entrypoints, and the config.json fields a packaged launch writes.
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { i18n } from '../common/i18n.ts';
import {
  ComponentFailure, type ComponentPlatform, componentPlatform, dropUnmet, type LockEntry, type Manifest, parseLock, parseManifest, type Reason,
} from '../common/components.ts';
import { type Config, ConfigError } from '../common/config.ts';
import { isObject, parseJson } from '../common/json.ts';
import { compareVersions } from '../../../../protocol/ui-bridge/components.mts';
import type { ShellPlatform } from '../../../../protocol/ui-bridge/shell.mts';

/** A component that resolved; `store`: the copy agentd installed in the component store, not the app's own. */
interface Component { manifest: Manifest; payload: string; entrypoints: Record<string, string>; source: 'bundle' | 'store' }

/** The ids agentd's store may hold, in place of the app's own copy or without one. */
const STORE_IDS: readonly string[] = ['harness.pi', 'voice.gsv', 'voice.breeze', 'props.cardtable'];

/** The real path, or null when it does not resolve. */
function real(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** `file` exists and, links resolved, stays under `root` (a real path). */
const inside = (file: string, root: string): boolean => real(file)?.startsWith(root + sep) ?? false;

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** The component `id` at `dir`: `component.json` and `payload/`. `contents`: where a component's placed files sit, which has no
 *  payload of its own. Throws ComponentFailure with the reason it does not hold. */
function load(dir: string, id: string, platform: ComponentPlatform, source: 'bundle' | 'store', contents?: string): Component {
  const text = readText(join(dir, 'component.json'));
  if (text === null) throw new ComponentFailure(id, 'componentMissing');
  const manifest = parseManifest(text, platform);
  if (manifest === null) throw new ComponentFailure(id, 'manifestInvalid');
  if (manifest.id !== id) throw new ComponentFailure(id, 'manifestMismatch');
  const fail = (reason: Reason) => new ComponentFailure(id, reason, manifest.provides);
  const payload = contents ?? join(dir, 'payload'), root = real(payload), placed = Object.entries(manifest.placed);
  if (root === null || !statSync(root).isDirectory() || !placed.every(([, target]) => inside(join(payload, target), root))) throw fail('componentMissing');
  const entrypoints: Record<string, string> = {};
  for (const [name, path] of Object.entries(manifest.entrypoints)) {
    const place = placed.find(([from]) => path === from || path.startsWith(from + '/'));
    const file = join(payload, place ? place[1] + path.slice(place[0].length) : path);
    if (!inside(file, root)) throw fail('entrypointMissing');
    entrypoints[name] = file;
  }
  return { manifest, payload, entrypoints, source };
}

/** What `read` answers, or the ComponentFailure it throws. */
function attempt<T>(read: () => T): T | ComponentFailure {
  try {
    return read();
  } catch (e) {
    if (e instanceof ComponentFailure) return e;
    throw e;
  }
}

/**
 * `resources/components` holds `<id>/` with `component.json` and `payload/`; the files of `host` and `renderer` sit in `Contents`
 * (on Windows the portable directory) where `placed` says. Throws when the lock or `host` is unusable; any other component that
 * does not resolve, or requires one that does not, is left out and listed in `failures`. A STORE_IDS copy at
 * `<store>/<id>/<version>/` that `<store>/installed.json` names is used in place of the bundled one when it is newer, it resolves
 * and the composition stays whole with it.
 */
function resolveComponents(resources: string, platform: ComponentPlatform, store: string, log: (line: string) => void):
  { components: Component[]; failures: ComponentFailure[] } {
  const lock = parseLock(readText(join(resources, 'composition.lock.json')) ?? '', platform);
  const manifests = (components: Component[]) => components.map((c) => c.manifest);
  let components: Component[] = [], before: ComponentFailure[] = [];
  for (const { id } of [lock.host, ...lock.components] satisfies LockEntry[]) {
    const loaded = attempt(() => load(join(resources, 'components', id), id, platform, 'bundle', id === 'host' || id === 'renderer' ? dirname(resources) : undefined));
    if (!(loaded instanceof ComponentFailure)) components.push(loaded);
    else if (id === lock.host.id) throw loaded;
    else before.push(loaded);
  }
  let met = dropUnmet(lock, manifests(components), before);
  const installed = parseJson(readText(join(store, 'installed.json')) ?? '');
  for (const [id, version] of Object.entries(isObject(installed) ? installed : {})) {
    if (!STORE_IDS.includes(id)) continue;
    const bundled = components.find((c) => c.manifest.id === id)?.manifest.version;
    if (bundled !== undefined && compareVersions(String(version), bundled) <= 0) {
      log(`component ${id} ${String(version)} in ${store} not used: the app carries ${bundled}`);
      continue;
    }
    const failed = attempt(() => {
      const copy = load(join(store, id, String(version)), id, platform, 'store');
      const trial = components.some((c) => c.manifest.id === id) ? components.map((c) => (c.manifest.id === id ? copy : c)) : [...components, copy];
      const trialBefore = before.filter((f) => f.component !== id), next = dropUnmet(lock, manifests(trial), trialBefore);
      const kept = new Set(next.kept.map((m) => m.id));
      // Taken only when it and everything the bundled copy kept still resolve.
      if (!kept.has(id) || met.kept.some((m) => !kept.has(m.id))) throw new ComponentFailure(id, 'requirementUnmet');
      [components, before, met] = [trial, trialBefore, next];
    });
    if (failed) log(`component ${id} ${String(version)} in ${store} not used: ${failed.reason}`);
  }
  const kept = new Set(met.kept);
  return { components: components.filter((c) => kept.has(c.manifest)), failures: met.failures };
}

/** What the lock resolved to; a path is null when its component is in `missing`, or optional and not in the lock. */
export interface Composition {
  agentd: string | null; python: string | null; renderer: string | null; webUI: string | null; launcher: string | null;
  /** `harness.pi` → its payload directory; agentd exits 2 on any other --harness-site ID (C9). */
  harnessSites: Record<string, string>;
  /** `voice.gsv`'s gsv.cpp server and text sidecar script. */
  gsvServer: string | null; gsvSidecar: string | null;
  breezeServer: string | null;
  /** `props.cardtable`'s props package file. */
  cardTable: string | null;
  /** Components other than host that did not resolve → why. */
  missing: Record<string, Reason>;
  hostRequires: Record<string, string>;
  /** The resolved components a store copy can replace: what `components.list` answers. */
  inUse: ComponentInUse[];
}

export interface ComponentInUse { id: string; version: string; bytes: number; source: 'bundle' | 'store' }

/** A packaged launch's components, with the copies the component store `store` holds; `log` gets a line for each store copy not
 *  used. Throws ConfigError when the lock or the host is unusable; nothing starts then. */
export function prepareComponents(options: { resources: string; platform: ShellPlatform; store: string; log: (line: string) => void }): Composition {
  const resolved = attempt(() => resolveComponents(options.resources, componentPlatform(options.platform), options.store, options.log));
  if (resolved instanceof ComponentFailure) {
    throw new ConfigError(i18n.t('appMain:components.unusable', { component: resolved.component ?? 'composition.lock.json', reason: resolved.reason }));
  }
  const { components, failures } = resolved;
  const missing: Record<string, Reason> = Object.fromEntries(failures.map((f) => [f.component, f.reason]));
  const find = (id: string) => components.find((c) => c.manifest.id === id);
  const at = (id: string, path: (c: Component) => string | undefined): string | null => {
    const component = find(id), value = component && path(component);
    if (value === undefined) missing[id] ??= component ? 'entrypointMissing' : 'componentMissing';
    return value ?? null;
  };
  const agentd = (c: Component) => (existsSync(join(c.payload, 'agentd')) ? join(c.payload, 'agentd') : undefined);
  const pi = find('harness.pi'), gsv = find('voice.gsv')?.entrypoints;
  return {
    agentd: at('agentd', agentd), python: at('runtime.python', (c) => c.entrypoints.python), renderer: at('renderer', (c) => c.entrypoints.executable),
    webUI: at('web-ui', (c) => c.payload), launcher: at('agentd', (c) => c.entrypoints.launcher), harnessSites: pi ? { 'harness.pi': pi.payload } : {},
    gsvServer: gsv?.server ?? null, gsvSidecar: gsv?.sidecar ?? null, breezeServer: find('voice.breeze')?.entrypoints.server ?? null,
    cardTable: find('props.cardtable')?.entrypoints.package ?? null, missing,
    hostRequires: find('host')!.manifest.requires,
    inUse: components.filter((c) => STORE_IDS.includes(c.manifest.id))
      .map(({ manifest: { id, version, bytes }, source }) => ({ id, version, bytes, source })),
  };
}

/** `config` with the composition's paths for agentd, as setComposition writes them: what a restart launches with. */
export function composedConfig(config: Config, composition: Composition): Config {
  return { ...config, harnessSites: composition.harnessSites, gsvServer: composition.gsvServer ?? '', gsvSidecarScript: composition.gsvSidecar ?? '',
    breezeServer: composition.breezeServer ?? '', missingComponents: composition.missing };
}

/** Sets the composition's paths and `missing_components` on a config.json object, keeping its other keys. */
export function setComposition(c: Record<string, unknown>, composition: Composition): void {
  // A missing component's paths are empty: `missing_components` keeps its child from starting.
  c.avatar_executable = composition.renderer ?? '';
  c.agentd_dir = composition.agentd ?? '';
  c.python = composition.python ?? '';
  c.agentd_launcher = composition.launcher ?? '';
  c.harness_sites = composition.harnessSites;
  for (const [key, path] of [['gsv_server', composition.gsvServer], ['gsv_sidecar_script', composition.gsvSidecar], ['breeze_server', composition.breezeServer]] as const) {
    if (path !== null) c[key] = path;
    else delete c[key];
  }
  if (Object.keys(composition.missing).length > 0) c.missing_components = composition.missing;
  else delete c.missing_components;
}
